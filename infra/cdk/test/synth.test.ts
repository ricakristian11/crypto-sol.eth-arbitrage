import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { ArbStack, DOCKERFILE, REPO_ROOT } from '../lib/arb-stack.js';
import {
  APP_ENVS,
  CONTAINER_PORT,
  NODE_RPC_PORTS,
  assertProdInvariants,
  configFor,
  isLlmVariable,
} from '../lib/config.js';
import type { AppEnv } from '../lib/config.js';
import { readStackOptions } from '../lib/context.js';
import type { StackOptions } from '../lib/context.js';

// ---- minimal typings for the template fragments the assertions read ---------------------------------
interface KeyValue {
  Name: string;
  Value: string;
}
interface SecretRef {
  Name: string;
  ValueFrom: unknown;
}
interface MountPoint {
  ContainerPath: string;
  SourceVolume: string;
  ReadOnly: boolean;
}
interface ContainerDefinition {
  Name: string;
  Image: unknown;
  Environment?: KeyValue[];
  Secrets?: SecretRef[];
  ReadonlyRootFilesystem?: boolean;
  User?: string;
  LinuxParameters?: { InitProcessEnabled?: boolean; Capabilities?: { Drop?: string[] } };
  MountPoints?: MountPoint[];
  PortMappings?: { ContainerPort: number }[];
}
interface TaskDefinitionResource {
  Properties: {
    Cpu: string;
    Memory: string;
    RequiresCompatibilities: string[];
    RuntimePlatform?: { CpuArchitecture: string; OperatingSystemFamily: string };
    ContainerDefinitions: ContainerDefinition[];
    TaskRoleArn: { 'Fn::GetAtt': [string, string] };
    Volumes?: { Name: string }[];
  };
}
interface SgRule {
  FromPort?: number;
  ToPort?: number;
  IpProtocol: string;
  CidrIp?: string;
  SourceSecurityGroupId?: unknown;
  DestinationSecurityGroupId?: unknown;
  GroupId?: unknown;
}
interface SecurityGroupResource {
  Properties: {
    GroupDescription: string;
    SecurityGroupIngress?: SgRule[];
    SecurityGroupEgress?: SgRule[];
  };
}
interface IngressResource {
  Properties: SgRule;
}
interface PolicyResource {
  Properties: { Roles?: { Ref: string }[] };
}
interface RoleResource {
  Properties: { ManagedPolicyArns?: unknown[]; Policies?: unknown[] };
}

function resources<T>(template: Template, type: string): T[] {
  return Object.values(template.findResources(type)) as T[];
}
function single<T>(template: Template, type: string): T {
  const all = resources<T>(template, type);
  expect(all, `exactly one ${type}`).toHaveLength(1);
  const first = all[0];
  if (first === undefined) throw new Error(`no ${type} in template`);
  return first;
}
function apiContainer(template: Template): ContainerDefinition {
  const task = single<TaskDefinitionResource>(template, 'AWS::ECS::TaskDefinition');
  const api = task.Properties.ContainerDefinitions.find((c) => c.Name === 'api');
  if (api === undefined) throw new Error('no api container in task definition');
  return api;
}
function envMap(container: ContainerDefinition): Record<string, string> {
  return Object.fromEntries((container.Environment ?? []).map((kv) => [kv.Name, kv.Value]));
}
function ingressRules(template: Template): SgRule[] {
  const inline = resources<SecurityGroupResource>(template, 'AWS::EC2::SecurityGroup').flatMap(
    (sg) => sg.Properties.SecurityGroupIngress ?? [],
  );
  const standalone = resources<IngressResource>(template, 'AWS::EC2::SecurityGroupIngress').map(
    (r) => r.Properties,
  );
  return [...inline, ...standalone];
}

const BASE_CONTEXT = {
  '@aws-cdk/aws-ecs:removeDefaultDeploymentAlarm': true,
  '@aws-cdk/core:checkSecretUsage': true,
};

function build(
  env: AppEnv,
  extra: Partial<StackOptions> = {},
  stackEnv?: cdk.Environment,
): { app: cdk.App; stack: ArbStack } {
  const app = new cdk.App({ context: BASE_CONTEXT });
  const stack = new ArbStack(app, `arb-${env}`, {
    env: stackEnv,
    config: configFor(env),
    options: { env, ...extra },
  });
  return { app, stack };
}

const stacks = new Map<AppEnv, ArbStack>();
const templates = new Map<AppEnv, Template>();
function templateFor(env: AppEnv): Template {
  const t = templates.get(env);
  if (t === undefined) throw new Error(`no template for ${env}`);
  return t;
}
function stackFor(env: AppEnv): ArbStack {
  const s = stacks.get(env);
  if (s === undefined) throw new Error(`no stack for ${env}`);
  return s;
}

beforeAll(() => {
  for (const env of APP_ENVS) {
    const { stack } = build(env);
    stacks.set(env, stack);
    templates.set(env, Template.fromStack(stack));
  }
});

describe('every environment', () => {
  it.each(APP_ENVS)('%s: core resources exist', (env) => {
    const template = templateFor(env);
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
    template.resourceCountIs('AWS::ECS::Cluster', 1);
    template.resourceCountIs('AWS::ECS::Service', 1);
    template.resourceCountIs('AWS::ECS::TaskDefinition', 1);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
    template.resourceCountIs('AWS::Logs::LogGroup', 1);
    template.hasResourceProperties('AWS::ECS::Cluster', {
      ClusterName: `arb-${env}`,
      ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }],
    });
  });

  it.each(APP_ENVS)(
    '%s: ARM64 Linux Fargate task, read-only root, non-root user, writable /app/data',
    (env) => {
      const task = single<TaskDefinitionResource>(templateFor(env), 'AWS::ECS::TaskDefinition');
      expect(task.Properties.RequiresCompatibilities).toEqual(['FARGATE']);
      expect(task.Properties.RuntimePlatform).toEqual({
        CpuArchitecture: 'ARM64',
        OperatingSystemFamily: 'LINUX',
      });
      expect(task.Properties.Volumes?.map((v) => v.Name).sort()).toEqual(['data', 'tmp']);
      const api = apiContainer(templateFor(env));
      expect(api.ReadonlyRootFilesystem).toBe(true);
      expect(api.User).toBe('app');
      expect(api.LinuxParameters?.InitProcessEnabled).toBe(true);
      expect(api.LinuxParameters?.Capabilities?.Drop).toEqual(['ALL']);
      expect(api.PortMappings?.map((p) => p.ContainerPort)).toEqual([CONTAINER_PORT]);
      expect(api.MountPoints).toEqual(
        expect.arrayContaining([
          { ContainerPath: '/app/data', SourceVolume: 'data', ReadOnly: false },
          { ContainerPath: '/tmp', SourceVolume: 'tmp', ReadOnly: false },
        ]),
      );
    },
  );

  it.each(APP_ENVS)(
    '%s: one task, no autoscaling, circuit breaker with rollback, health check and sticky sessions',
    (env) => {
      const template = templateFor(env);
      template.hasResourceProperties('AWS::ECS::Service', {
        ServiceName: `arb-${env}`,
        DesiredCount: 1,
        DeploymentConfiguration: Match.objectLike({
          DeploymentCircuitBreaker: { Enable: true, Rollback: true },
          MinimumHealthyPercent: 0,
          MaximumPercent: 100,
        }),
        EnableExecuteCommand: Match.absent(),
        LoadBalancers: [Match.objectLike({ ContainerName: 'api', ContainerPort: CONTAINER_PORT })],
      });
      template.resourceCountIs('AWS::ApplicationAutoScaling::ScalableTarget', 0);
      template.resourceCountIs('AWS::ApplicationAutoScaling::ScalingPolicy', 0);
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        HealthCheckPath: '/api/health',
        HealthCheckIntervalSeconds: 15,
        TargetType: 'ip',
        TargetGroupAttributes: Match.arrayWith([
          { Key: 'stickiness.enabled', Value: 'true' },
          { Key: 'stickiness.type', Value: 'lb_cookie' },
        ]),
      });
    },
  );

  it.each(APP_ENVS)(
    '%s: task role has no IAM statements; execution role reads only the referenced secrets',
    (env) => {
      const template = templateFor(env);
      const task = single<TaskDefinitionResource>(template, 'AWS::ECS::TaskDefinition');
      const taskRoleId = task.Properties.TaskRoleArn['Fn::GetAtt'][0];
      const policies = resources<PolicyResource>(template, 'AWS::IAM::Policy');
      const attachedToTaskRole = policies.filter((p) =>
        (p.Properties.Roles ?? []).some((r) => r.Ref === taskRoleId),
      );
      expect(attachedToTaskRole).toHaveLength(0);
      const taskRole = template.findResources('AWS::IAM::Role')[taskRoleId] as
        RoleResource | undefined;
      expect(taskRole).toBeDefined();
      expect(taskRole?.Properties.ManagedPolicyArns).toBeUndefined();
      expect(taskRole?.Properties.Policies).toBeUndefined();
      // No wildcard secret access anywhere in the stack.
      const json = JSON.stringify(template.toJSON());
      expect(json).not.toContain('"secretsmanager:*"');
      expect(json).not.toMatch(/secretsmanager:GetSecretValue"[^}]*"Resource":"\*"/);
    },
  );

  it.each(APP_ENVS)(
    '%s: security groups expose no RPC ports and the task SG only accepts the ALB on 8787',
    (env) => {
      const template = templateFor(env);
      const rpcPorts: number[] = [NODE_RPC_PORTS.solana, NODE_RPC_PORTS.ethereum, 8900, 8546];
      const ingress = ingressRules(template);
      for (const rule of ingress) {
        expect(rpcPorts, `ingress on RPC port ${String(rule.FromPort)}`).not.toContain(
          rule.FromPort,
        );
        if (rule.CidrIp === '0.0.0.0/0') expect([80, 443]).toContain(rule.FromPort);
      }
      const appSg = resources<SecurityGroupResource>(template, 'AWS::EC2::SecurityGroup').find(
        (sg) => sg.Properties.GroupDescription === `arb-${env} api tasks`,
      );
      expect(appSg).toBeDefined();
      expect(appSg?.Properties.SecurityGroupIngress).toBeUndefined();
      expect(
        appSg?.Properties.SecurityGroupEgress?.map((r) => r.FromPort).sort(
          (a, b) => (a ?? 0) - (b ?? 0),
        ),
      ).toEqual([443, 8545, 8899]);
      const albToTask = resources<IngressResource>(
        template,
        'AWS::EC2::SecurityGroupIngress',
      ).filter((r) => r.Properties.FromPort === CONTAINER_PORT);
      expect(albToTask).toHaveLength(1);
      expect(albToTask[0]?.Properties.SourceSecurityGroupId).toBeDefined();
      expect(albToTask[0]?.Properties.CidrIp).toBeUndefined();
      template.hasOutput('AppSecurityGroupId', { Export: { Name: `arb-${env}-app-sg` } });
    },
  );

  it.each(APP_ENVS)(
    '%s: TRUST_PROXY is the VPC CIDR so request.ip is the client behind the ALB, never `true`',
    (env) => {
      const environment = envMap(apiContainer(templateFor(env)));
      const trustProxy: unknown = environment.TRUST_PROXY;
      expect(trustProxy).toBeDefined();
      expect(trustProxy).not.toBe('true');
      // A new VPC resolves its CIDR at deploy time (Fn::GetAtt Vpc.CidrBlock).
      expect(JSON.stringify(trustProxy)).toContain('CidrBlock');
    },
  );

  it.each(APP_ENVS)('%s: ALB 5xx-rate and unhealthy-host alarms exist', (env) => {
    const template = templateFor(env);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: `arb-${env}-alb-5xx-rate`,
      Threshold: 5,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: `arb-${env}-unhealthy-hosts`,
    });
  });

  it.each(APP_ENVS)(
    '%s: synth without Docker stages the repo as an image asset (no build)',
    (env) => {
      expect(existsSync(path.join(REPO_ROOT, DOCKERFILE))).toBe(true);
      const api = apiContainer(templateFor(env));
      expect(JSON.stringify(api.Image)).toContain('container-assets');
    },
  );
});

describe('dev and beta', () => {
  it.each(['dev', 'beta'] as const)(
    '%s: LLM variables + ANTHROPIC_API_KEY from Secrets Manager, Spot, 1 vCPU / 2 GB, 30-day logs',
    (env) => {
      const template = templateFor(env);
      const api = apiContainer(template);
      const environment = envMap(api);
      expect(environment).toMatchObject({
        APP_ENV: env,
        FEEDS: 'live',
        FEEDS_FALLBACK: 'simulated',
        GATE_MODE: 'lr-or-rules',
        LLM_PROVIDER: 'anthropic',
        HISTORY_DIR: '',
      });
      expect(environment.LLM_MODEL).toBeDefined();
      expect(environment.ANTHROPIC_API_KEY).toBeUndefined(); // never plaintext
      const secretNames = (api.Secrets ?? []).map((s) => s.Name);
      expect(secretNames).toEqual(['ANTHROPIC_API_KEY']);
      expect(JSON.stringify(api.Secrets)).toContain(`arb/${env}/anthropic-api-key`);
      const task = single<TaskDefinitionResource>(template, 'AWS::ECS::TaskDefinition');
      expect(task.Properties.Cpu).toBe('1024');
      expect(task.Properties.Memory).toBe('2048');
      template.hasResourceProperties('AWS::ECS::Service', {
        CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE_SPOT', Weight: 1 }],
      });
      template.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: `/arb/${env}/api`,
        RetentionInDays: 30,
      });
    },
  );

  it('dev: CORS is open and there is no feed_down alarm', () => {
    expect(envMap(apiContainer(templateFor('dev'))).CORS_ORIGIN).toBe('*');
    templateFor('dev').resourceCountIs('AWS::Logs::MetricFilter', 0);
    templateFor('dev').resourceCountIs('AWS::CloudWatch::Alarm', 2);
  });

  it('beta: feed_down metric-filter alarm and placeholder CORS warning', () => {
    const template = templateFor('beta');
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: Match.stringLikeRegexp('feed_down'),
      MetricTransformations: [
        Match.objectLike({
          MetricName: 'feed_down',
          MetricNamespace: 'arb/beta',
          MetricValue: '1',
        }),
      ],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'arb-beta-feed-down' });
    template.resourceCountIs('AWS::CloudWatch::Alarm', 3);
    Annotations.fromStack(stackFor('beta')).hasWarning(
      '*',
      Match.stringLikeRegexp('CORS_ORIGIN is the placeholder'),
    );
  });
});

describe('prod', () => {
  it('has no LLM variables, no LLM secret, lr gate, no simulated fallback', () => {
    const api = apiContainer(templateFor('prod'));
    const environment = envMap(api);
    expect(Object.keys(environment).filter(isLlmVariable)).toEqual([]);
    expect((api.Secrets ?? []).map((s) => s.Name).filter(isLlmVariable)).toEqual([]);
    expect(environment).toMatchObject({
      APP_ENV: 'prod',
      GATE_MODE: 'lr',
      FEEDS: 'live',
      FEEDS_FALLBACK: 'none',
      LOG_LEVEL: 'info',
    });
    expect(JSON.stringify(templateFor('prod').toJSON())).not.toMatch(/anthropic/i);
  });

  it('runs one on-demand 2 vCPU / 4 GB task with 90-day retained logs and the feed_down alarm', () => {
    const template = templateFor('prod');
    const task = single<TaskDefinitionResource>(template, 'AWS::ECS::TaskDefinition');
    expect(task.Properties.Cpu).toBe('2048');
    expect(task.Properties.Memory).toBe('4096');
    template.hasResourceProperties('AWS::ECS::Service', {
      DesiredCount: 1,
      LaunchType: 'FARGATE',
      CapacityProviderStrategy: Match.absent(),
    });
    template.resourceCountIs('AWS::ECS::ClusterCapacityProviderAssociations', 0);
    template.hasResource('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: '/arb/prod/api', RetentionInDays: 90 },
      DeletionPolicy: 'Retain',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'arb-prod-feed-down' });
    expect(stackFor('prod').terminationProtection).toBe(true);
  });

  it('config guard rejects any prod configuration that carries LLM settings or a second task', () => {
    const prod = configFor('prod');
    expect(() =>
      assertProdInvariants({ ...prod, llm: { anthropicSecretName: 'x', environment: {} } }),
    ).toThrow(/LLM/);
    expect(() =>
      assertProdInvariants({
        ...prod,
        environment: { ...prod.environment, LLM_PROVIDER: 'anthropic' },
      }),
    ).toThrow(/LLM_PROVIDER/);
    expect(() =>
      assertProdInvariants({
        ...prod,
        environment: { ...prod.environment, GATE_MODE: 'lr-or-rules' },
      }),
    ).toThrow(/GATE_MODE/);
    expect(() => assertProdInvariants({ ...prod, spot: true })).toThrow(/Spot/);
  });
});

describe('options', () => {
  it('HTTP only without a certificate, with a warning', () => {
    const template = templateFor('dev');
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 1);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Protocol: 'HTTP',
      Port: 80,
    });
    Annotations.fromStack(stackFor('dev')).hasWarning('*', Match.stringLikeRegexp('plain HTTP'));
  });

  it('certificateArn switches the ALB to HTTPS with an HTTP->HTTPS redirect', () => {
    const certificateArn =
      'arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
    const { stack } = build('beta', { certificateArn, domainName: 'beta.arb.example.com' });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 2);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Protocol: 'HTTPS',
      Port: 443,
      Certificates: [{ CertificateArn: certificateArn }],
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [
        { Type: 'redirect', RedirectConfig: Match.objectLike({ Protocol: 'HTTPS', Port: '443' }) },
      ],
    });
    expect(envMap(apiContainer(template)).CORS_ORIGIN).toBe('https://beta.arb.example.com');
    expect(
      ingressRules(template)
        .filter((r) => r.CidrIp === '0.0.0.0/0')
        .map((r) => r.FromPort)
        .sort(),
    ).toEqual([443, 80]);
  });

  it('nodeSecurityGroupId opens the node SG to the app SG on 8899 and 8545 only', () => {
    const { stack } = build('prod', {
      nodeSecurityGroupId: 'sg-0123456789abcdef0',
      solanaRpcUrl: 'http://10.0.1.10:8899',
      ethRpcUrl: 'http://10.0.1.11:8545',
    });
    const template = Template.fromStack(stack);
    const nodeIngress = resources<IngressResource>(
      template,
      'AWS::EC2::SecurityGroupIngress',
    ).filter((r) => r.Properties.GroupId === 'sg-0123456789abcdef0');
    expect(nodeIngress.map((r) => r.Properties.FromPort).sort()).toEqual([8545, 8899]);
    for (const r of nodeIngress) expect(r.Properties.SourceSecurityGroupId).toBeDefined();
    expect(envMap(apiContainer(template))).toMatchObject({
      SOLANA_RPC_URL: 'http://10.0.1.10:8899',
      ETH_RPC_URL: 'http://10.0.1.11:8545',
    });
    Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp('public RPC'));
  });

  it('rpcSecretArn moves the RPC URLs into Secrets Manager references', () => {
    const rpcSecretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:arb/prod/rpc-AbCdEf';
    const template = Template.fromStack(build('prod', { rpcSecretArn }).stack);
    const api = apiContainer(template);
    expect(envMap(api).SOLANA_RPC_URL).toBeUndefined();
    expect(envMap(api).ETH_RPC_URL).toBeUndefined();
    expect((api.Secrets ?? []).map((s) => s.Name).sort()).toEqual([
      'ETH_RPC_URL',
      'SOLANA_RPC_URL',
    ]);
    expect(JSON.stringify(api.Secrets)).toContain(`${rpcSecretArn}:SOLANA_RPC_URL::`);
  });

  it('imageTag uses the ECR repository instead of a local asset build', () => {
    const template = Template.fromStack(build('prod', { imageTag: 'abc1234' }).stack);
    const image = JSON.stringify(apiContainer(template).Image);
    expect(image).toContain('abc1234');
    expect(image).not.toContain('container-assets');
  });

  it('vpcId needs a concrete account/region, and imports the VPC when given one', () => {
    expect(() => build('dev', { vpcId: 'vpc-0123456789abcdef0' })).toThrow(/CDK_DEFAULT_ACCOUNT/);
    const { stack } = build(
      'dev',
      { vpcId: 'vpc-0123456789abcdef0' },
      { account: '123456789012', region: 'us-east-1' },
    );
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::EC2::VPC', 0);
    template.resourceCountIs('AWS::ECS::Service', 1);
  });

  it('the asset staged for the image contains the Dockerfile and no node_modules', () => {
    const { app } = build('prod');
    const assembly = app.synth();
    const assetDirs = readdirSync(assembly.directory).filter((name) => name.startsWith('asset.'));
    expect(assetDirs.length).toBeGreaterThan(0);
    const staged = path.join(assembly.directory, assetDirs[0] ?? '');
    expect(existsSync(path.join(staged, DOCKERFILE))).toBe(true);
    expect(existsSync(path.join(staged, 'package.json'))).toBe(true);
    expect(existsSync(path.join(staged, 'node_modules'))).toBe(false);
    expect(existsSync(path.join(staged, 'infra/cdk/node_modules'))).toBe(false);
    expect(existsSync(path.join(staged, 'infra/cdk/cdk.out'))).toBe(false);
  });
});

describe('context parsing', () => {
  const source = (ctx: Record<string, unknown>) => ({ tryGetContext: (key: string) => ctx[key] });

  it('defaults to dev and validates every key', () => {
    expect(readStackOptions(source({})).env).toBe('dev');
    expect(readStackOptions(source({ env: 'prod', imageTag: 'v1.2.3' }))).toMatchObject({
      env: 'prod',
      imageTag: 'v1.2.3',
    });
    expect(() => readStackOptions(source({ env: 'staging' }))).toThrow(/dev\|beta\|prod/);
    expect(() => readStackOptions(source({ vpcId: 'not-a-vpc' }))).toThrow(/vpcId/);
    expect(() => readStackOptions(source({ certificateArn: 'arn:aws:iam::123:role/x' }))).toThrow(
      /certificateArn/,
    );
    expect(() => readStackOptions(source({ domainName: '-bad.example.com' }))).toThrow(
      /domainName/,
    );
    expect(() => readStackOptions(source({ availabilityZone: 'us-east-1' }))).toThrow(
      /availabilityZone/,
    );
    expect(() => readStackOptions(source({ solanaRpcUrl: 'ftp://x' }))).toThrow(/solanaRpcUrl/);
    expect(() =>
      readStackOptions(
        source({
          rpcSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:a',
          ethRpcUrl: 'http://x',
        }),
      ),
    ).toThrow(/not both/);
    expect(readStackOptions(source({ env: 'beta', vpcId: '' })).vpcId).toBeUndefined();
  });
});
