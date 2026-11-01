/**
 * One stack per environment: VPC (new or imported), ECS cluster, a single ARM64 Fargate task behind an
 * ALB, log group, Secrets Manager references and CloudWatch alarms. See docs/AWS_DEPLOYMENT.md section 2
 * for the spec and docs/SECURITY.md sections 3.12/3.13 for the hardening checklist this implements.
 *
 * Paper trading only: the task role has no AWS permissions and nothing here can sign or broadcast.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import {
  aws_certificatemanager as acm,
  aws_cloudwatch as cw,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_ecr_assets as ecrAssets,
  aws_ecs as ecs,
  aws_ecs_patterns as patterns,
  aws_elasticloadbalancingv2 as elbv2,
  aws_kms as kms,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { CONTAINER_PORT, DATA_MOUNT_PATH, NODE_RPC_PORTS, TMP_MOUNT_PATH } from './config.js';
import type { EnvConfig } from './config.js';
import type { StackOptions } from './context.js';

/** Repository root: the Docker build context (infra/docker/Dockerfile does `COPY . .`). */
export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
export const DOCKERFILE = 'infra/docker/Dockerfile';

/**
 * Extra patterns staged out of the image asset. `DockerImageAsset` already applies the repo's
 * `.dockerignore` (node_modules, dist, .git, root .env files); these cover paths that file anchors to
 * the root. Keep this list free of `!` negations: a negation stops CDK from pruning ignored directories
 * and makes staging walk all of node_modules (seconds instead of milliseconds per synth).
 */
const ASSET_EXCLUDES = ['**/cdk.out', '**/.env', '**/.env.*', '**/*.pem', '**/*.key'];

export interface ArbStackProps extends cdk.StackProps {
  readonly config: EnvConfig;
  readonly options: StackOptions;
}

export class ArbStack extends cdk.Stack {
  /** Security group of the API tasks. Allow it on the node security groups (8899 Solana, 8545 Ethereum). */
  readonly appSecurityGroup: ec2.SecurityGroup;
  readonly service: patterns.ApplicationLoadBalancedFargateService;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: ArbStackProps) {
    super(scope, id, { terminationProtection: props.config.appEnv === 'prod', ...props });
    const { config, options } = props;
    const appEnv = config.appEnv;
    const envAgnostic = cdk.Token.isUnresolved(this.account) || cdk.Token.isUnresolved(this.region);
    if (envAgnostic && (options.vpcId !== undefined || options.availabilityZone !== undefined)) {
      throw new Error(
        'vpcId and availabilityZone need a concrete account/region: set CDK_DEFAULT_ACCOUNT and CDK_DEFAULT_REGION',
      );
    }

    // --- Network ------------------------------------------------------------------------------------
    const vpc =
      options.vpcId !== undefined
        ? ec2.Vpc.fromLookup(this, 'Vpc', { vpcId: options.vpcId })
        : new ec2.Vpc(this, 'Vpc', { maxAzs: 2, natGateways: 1 });

    this.appSecurityGroup = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc,
      description: `arb-${appEnv} api tasks`,
      allowAllOutbound: false,
    });
    this.appSecurityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS: exchanges, DEX APIs, hosted RPC, ECR, Secrets Manager, CloudWatch',
    );
    const nodePeer =
      options.nodeSecurityGroupId !== undefined
        ? ec2.Peer.securityGroupId(options.nodeSecurityGroupId)
        : ec2.Peer.ipv4(vpc.vpcCidrBlock);
    this.appSecurityGroup.addEgressRule(
      nodePeer,
      ec2.Port.tcp(NODE_RPC_PORTS.solana),
      'Solana RPC node (Node Runners)',
    );
    this.appSecurityGroup.addEgressRule(
      nodePeer,
      ec2.Port.tcp(NODE_RPC_PORTS.ethereum),
      'Ethereum RPC node (Node Runners)',
    );
    if (options.nodeSecurityGroupId !== undefined) {
      const nodeSg = ec2.SecurityGroup.fromSecurityGroupId(
        this,
        'NodeSecurityGroup',
        options.nodeSecurityGroupId,
        { mutable: true },
      );
      nodeSg.addIngressRule(
        this.appSecurityGroup,
        ec2.Port.tcp(NODE_RPC_PORTS.solana),
        `arb-${appEnv} api -> Solana RPC`,
      );
      nodeSg.addIngressRule(
        this.appSecurityGroup,
        ec2.Port.tcp(NODE_RPC_PORTS.ethereum),
        `arb-${appEnv} api -> Ethereum RPC`,
      );
    }

    // --- Cluster, logs ------------------------------------------------------------------------------
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: `arb-${appEnv}`,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
      enableFargateCapacityProviders: config.spot,
    });

    this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/arb/${appEnv}/api`,
      retention:
        config.logRetentionDays === 90
          ? logs.RetentionDays.THREE_MONTHS
          : logs.RetentionDays.ONE_MONTH,
      removalPolicy: appEnv === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // --- Task definition ----------------------------------------------------------------------------
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      family: `arb-${appEnv}`,
      cpu: config.cpu,
      memoryLimitMiB: config.memoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      // Ephemeral (task-scoped) bind mounts: Fargate has no tmpfs support.
      volumes: [{ name: 'data' }, { name: 'tmp' }],
    });

    const image =
      options.imageTag !== undefined
        ? ecs.ContainerImage.fromEcrRepository(
            ecr.Repository.fromRepositoryName(this, 'ImageRepository', config.ecrRepositoryName),
            options.imageTag,
          )
        : ecs.ContainerImage.fromAsset(REPO_ROOT, {
            file: DOCKERFILE,
            platform: ecrAssets.Platform.LINUX_ARM64,
            exclude: ASSET_EXCLUDES,
          });

    const corsOrigin =
      options.domainName !== undefined ? `https://${options.domainName}` : config.corsOrigin;
    if (options.domainName === undefined && config.corsOriginIsPlaceholder) {
      cdk.Annotations.of(this).addWarningV2(
        'arb:cors-placeholder',
        `CORS_ORIGIN is the placeholder ${config.corsOrigin}; pass -c domainName=<host> for the real origin.`,
      );
    }
    if (
      appEnv === 'prod' &&
      options.rpcSecretArn === undefined &&
      (options.solanaRpcUrl === undefined || options.ethRpcUrl === undefined)
    ) {
      cdk.Annotations.of(this).addWarningV2(
        'arb:public-rpc-in-prod',
        'prod is using public RPC defaults; pass -c solanaRpcUrl/-c ethRpcUrl (Node Runners) or -c rpcSecretArn.',
      );
    }

    const environment: Record<string, string> = {
      ...config.environment,
      CORS_ORIGIN: corsOrigin,
      // SECURITY.md §3.2/§3.4: trust X-Forwarded-For from the ALB (inside the VPC) only, so the
      // per-IP WebSocket cap and the mining rate limit see the client, not the load balancer.
      TRUST_PROXY: vpc.vpcCidrBlock,
    };
    const secrets: Record<string, ecs.Secret> = {};
    if (options.rpcSecretArn !== undefined) {
      const rpcSecret = secretsmanager.Secret.fromSecretCompleteArn(
        this,
        'RpcSecret',
        options.rpcSecretArn,
      );
      secrets.SOLANA_RPC_URL = ecs.Secret.fromSecretsManager(rpcSecret, 'SOLANA_RPC_URL');
      secrets.ETH_RPC_URL = ecs.Secret.fromSecretsManager(rpcSecret, 'ETH_RPC_URL');
    } else {
      environment.SOLANA_RPC_URL = options.solanaRpcUrl ?? config.rpc.solana;
      environment.ETH_RPC_URL = options.ethRpcUrl ?? config.rpc.eth;
    }
    if (config.llm !== undefined) {
      Object.assign(environment, config.llm.environment);
      const anthropic = secretsmanager.Secret.fromSecretNameV2(
        this,
        'AnthropicApiKey',
        config.llm.anthropicSecretName,
      );
      secrets.ANTHROPIC_API_KEY = ecs.Secret.fromSecretsManager(anthropic);
    }
    if (options.secretsKmsKeyArn !== undefined && Object.keys(secrets).length > 0) {
      kms.Key.fromKeyArn(this, 'SecretsKey', options.secretsKmsKeyArn).grantDecrypt(
        taskDefinition.obtainExecutionRole(),
      );
    }

    const linuxParameters = new ecs.LinuxParameters(this, 'LinuxParameters', {
      initProcessEnabled: true,
    });
    linuxParameters.dropCapabilities(ecs.Capability.ALL);

    const container = taskDefinition.addContainer('api', {
      containerName: 'api',
      image,
      environment,
      secrets,
      logging: ecs.LogDrivers.awsLogs({ logGroup: this.logGroup, streamPrefix: 'api' }),
      readonlyRootFilesystem: true,
      user: 'app',
      linuxParameters,
      portMappings: [{ containerPort: CONTAINER_PORT, protocol: ecs.Protocol.TCP }],
      healthCheck: {
        command: [
          'CMD-SHELL',
          `node -e "fetch('http://127.0.0.1:${CONTAINER_PORT}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`,
        ],
        interval: cdk.Duration.seconds(15),
        timeout: cdk.Duration.seconds(3),
        retries: 3,
        startPeriod: cdk.Duration.seconds(30),
      },
      stopTimeout: cdk.Duration.seconds(30),
    });
    container.addMountPoints(
      { containerPath: DATA_MOUNT_PATH, sourceVolume: 'data', readOnly: false },
      { containerPath: TMP_MOUNT_PATH, sourceVolume: 'tmp', readOnly: false },
    );

    // --- Service + ALB ------------------------------------------------------------------------------
    const certificate =
      options.certificateArn !== undefined
        ? acm.Certificate.fromCertificateArn(this, 'Certificate', options.certificateArn)
        : undefined;
    if (certificate === undefined) {
      cdk.Annotations.of(this).addWarningV2(
        'arb:http-listener',
        'No certificateArn: the ALB serves plain HTTP on port 80. Pass -c certificateArn=<ACM arn> for HTTPS.',
      );
    }

    this.service = new patterns.ApplicationLoadBalancedFargateService(this, 'Service', {
      cluster,
      serviceName: `arb-${appEnv}`,
      loadBalancerName: `arb-${appEnv}`,
      taskDefinition,
      desiredCount: config.desiredCount,
      // One task at a time: a second replica would run its own diverging paper ledger.
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      circuitBreaker: { enable: true, rollback: true },
      publicLoadBalancer: true,
      certificate,
      protocol:
        certificate !== undefined
          ? elbv2.ApplicationProtocol.HTTPS
          : elbv2.ApplicationProtocol.HTTP,
      redirectHTTP: certificate !== undefined,
      securityGroups: [this.appSecurityGroup],
      taskSubnets: {
        subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        availabilityZones:
          options.availabilityZone !== undefined ? [options.availabilityZone] : undefined,
      },
      healthCheckGracePeriod: cdk.Duration.seconds(90),
      capacityProviderStrategies: config.spot
        ? [{ capacityProvider: 'FARGATE_SPOT', weight: 1 }]
        : undefined,
      // WebSocket clients idle between ticks; keep the ALB from cutting them at the 60 s default.
      idleTimeout: cdk.Duration.minutes(5),
    });

    const targetGroup = this.service.targetGroup;
    targetGroup.configureHealthCheck({
      path: '/api/health',
      interval: cdk.Duration.seconds(15),
      timeout: cdk.Duration.seconds(5),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
      healthyHttpCodes: '200',
    });
    targetGroup.enableCookieStickiness(cdk.Duration.hours(1)); // keeps /ws on the same task
    targetGroup.setAttribute('deregistration_delay.timeout_seconds', '15');

    // --- Alarms -------------------------------------------------------------------------------------
    const loadBalancer = this.service.loadBalancer;
    const fiveMinutes = cdk.Duration.minutes(5);
    const sum = { period: fiveMinutes, statistic: 'Sum' };
    const fiveXxRate = new cw.MathExpression({
      label: 'ALB 5xx %',
      period: fiveMinutes,
      expression: 'IF(requests > 0, 100 * (elb5xx + target5xx) / requests, 0)',
      usingMetrics: {
        elb5xx: loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, sum),
        target5xx: loadBalancer.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, sum),
        requests: loadBalancer.metrics.requestCount(sum),
      },
    });
    new cw.Alarm(this, 'Alb5xxRateAlarm', {
      alarmName: `arb-${appEnv}-alb-5xx-rate`,
      alarmDescription:
        'More than 5% of ALB requests returned 5xx over two consecutive 5-minute periods',
      metric: fiveXxRate,
      threshold: 5,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    });
    new cw.Alarm(this, 'UnhealthyHostAlarm', {
      alarmName: `arb-${appEnv}-unhealthy-hosts`,
      alarmDescription:
        'The API task has failed the ALB health check (/api/health) for three minutes',
      metric: targetGroup.metrics.unhealthyHostCount({
        period: cdk.Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 0,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    });
    if (config.feedDownAlarm) {
      const feedDown = new logs.MetricFilter(this, 'FeedDownFilter', {
        logGroup: this.logGroup,
        filterPattern: logs.FilterPattern.literal('"feed_down"'),
        metricNamespace: `arb/${appEnv}`,
        metricName: 'feed_down',
        metricValue: '1',
        defaultValue: 0,
      });
      new cw.Alarm(this, 'FeedDownAlarm', {
        alarmName: `arb-${appEnv}-feed-down`,
        alarmDescription: 'A live feed reported itself down (log line containing "feed_down")',
        metric: feedDown.metric({ period: fiveMinutes, statistic: 'Sum' }),
        threshold: 0,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      });
    }

    // --- Outputs ------------------------------------------------------------------------------------
    new cdk.CfnOutput(this, 'AppSecurityGroupId', {
      value: this.appSecurityGroup.securityGroupId,
      exportName: `arb-${appEnv}-app-sg`,
      description:
        'Allow this security group on the Node Runners node SGs for 8899 (Solana) and 8545 (Ethereum)',
    });
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'LogGroupName', { value: this.logGroup.logGroupName });
    new cdk.CfnOutput(this, 'CorsOrigin', {
      value: corsOrigin,
      description:
        options.domainName !== undefined
          ? 'Point this hostname at the ALB (CNAME/alias); the stack does not manage DNS'
          : 'CORS origin in use',
    });
  }
}
