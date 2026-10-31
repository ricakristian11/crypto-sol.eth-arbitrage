/**
 * Typed reader for `-c key=value` CDK context. Every value is validated here (the CDK context is the
 * boundary between the operator's shell and the stack), so the stack code can trust the shape.
 */
import { APP_ENVS, isAppEnv } from './config.js';
import type { AppEnv } from './config.js';

export interface StackOptions {
  readonly env: AppEnv;
  /** Import an existing VPC instead of creating one (requires CDK_DEFAULT_ACCOUNT/REGION). */
  readonly vpcId?: string;
  /** ACM certificate for the ALB; without it the listener is plain HTTP on port 80. */
  readonly certificateArn?: string;
  /** Deploy a prebuilt image `<ecr repo>:<imageTag>` instead of building infra/docker/Dockerfile locally. */
  readonly imageTag?: string;
  /** Public hostname the dashboard is served from; sets CORS_ORIGIN to https://<domainName>. DNS is not managed. */
  readonly domainName?: string;
  /** Security group of the Node Runners nodes; the stack adds ingress from the app SG on 8899/8545. */
  readonly nodeSecurityGroupId?: string;
  /** Pin tasks to one AZ (the one the nodes run in). Requires CDK_DEFAULT_ACCOUNT/REGION. */
  readonly availabilityZone?: string;
  /** Plain (keyless) RPC endpoints, e.g. the private Node Runners URLs. */
  readonly solanaRpcUrl?: string;
  readonly ethRpcUrl?: string;
  /** Full ARN of a JSON secret with SOLANA_RPC_URL / ETH_RPC_URL fields (keyed hosted RPC). */
  readonly rpcSecretArn?: string;
  /** Customer-managed KMS key that encrypts the referenced secrets (grants kms:Decrypt to the execution role). */
  readonly secretsKmsKeyArn?: string;
}

/** The part of a construct `Node` we read; keeps tests free of CDK apps. */
export interface ContextSource {
  tryGetContext(key: string): unknown;
}

interface Rule {
  readonly pattern: RegExp;
  readonly hint: string;
}

const RULES: Readonly<Record<Exclude<keyof StackOptions, 'env'>, Rule>> = {
  vpcId: { pattern: /^vpc-[0-9a-f]{8,17}$/, hint: 'vpc-0123456789abcdef0' },
  certificateArn: {
    pattern: /^arn:aws[a-z-]*:acm:[a-z0-9-]+:\d{12}:certificate\/[0-9a-f-]+$/,
    hint: 'an ACM certificate ARN',
  },
  imageTag: {
    pattern: /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/,
    hint: 'a docker tag such as a git sha',
  },
  domainName: {
    pattern: /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i,
    hint: 'a hostname such as arb.example.com',
  },
  nodeSecurityGroupId: { pattern: /^sg-[0-9a-f]{8,17}$/, hint: 'sg-0123456789abcdef0' },
  availabilityZone: { pattern: /^[a-z]{2}(-gov)?-[a-z]+-\d[a-z]$/, hint: 'us-east-1a' },
  solanaRpcUrl: {
    pattern: /^https?:\/\/[^\s,]+(,https?:\/\/[^\s,]+)*$/,
    hint: 'http(s) URL(s), comma separated',
  },
  ethRpcUrl: {
    pattern: /^https?:\/\/[^\s,]+(,https?:\/\/[^\s,]+)*$/,
    hint: 'http(s) URL(s), comma separated',
  },
  rpcSecretArn: {
    pattern: /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[^\s:]+$/,
    hint: 'a full Secrets Manager ARN',
  },
  secretsKmsKeyArn: {
    pattern: /^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]+$/,
    hint: 'a KMS key ARN',
  },
};

function optionalString(source: ContextSource, key: keyof typeof RULES): string | undefined {
  const raw: unknown = source.tryGetContext(key);
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new Error(`context "${key}" must be a string`);
  const rule = RULES[key];
  if (!rule.pattern.test(raw))
    throw new Error(`context "${key}" is not valid (expected ${rule.hint}): ${raw}`);
  return raw;
}

export function readStackOptions(source: ContextSource): StackOptions {
  const rawEnv: unknown = source.tryGetContext('env') ?? 'dev';
  if (!isAppEnv(rawEnv)) {
    throw new Error(
      `context "env" must be one of ${APP_ENVS.join('|')} (got ${JSON.stringify(rawEnv)})`,
    );
  }
  const options: StackOptions = {
    env: rawEnv,
    vpcId: optionalString(source, 'vpcId'),
    certificateArn: optionalString(source, 'certificateArn'),
    imageTag: optionalString(source, 'imageTag'),
    domainName: optionalString(source, 'domainName'),
    nodeSecurityGroupId: optionalString(source, 'nodeSecurityGroupId'),
    availabilityZone: optionalString(source, 'availabilityZone'),
    solanaRpcUrl: optionalString(source, 'solanaRpcUrl'),
    ethRpcUrl: optionalString(source, 'ethRpcUrl'),
    rpcSecretArn: optionalString(source, 'rpcSecretArn'),
    secretsKmsKeyArn: optionalString(source, 'secretsKmsKeyArn'),
  };
  if (
    options.rpcSecretArn !== undefined &&
    (options.solanaRpcUrl !== undefined || options.ethRpcUrl !== undefined)
  ) {
    throw new Error('use either rpcSecretArn or solanaRpcUrl/ethRpcUrl, not both');
  }
  return options;
}
