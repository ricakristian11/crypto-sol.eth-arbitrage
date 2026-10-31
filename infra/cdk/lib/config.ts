/**
 * Per-environment configuration for the ECS service, derived from docs/ENVIRONMENTS.md and
 * docs/AWS_DEPLOYMENT.md section 2. Everything here is static and reviewable: no secret values,
 * only the *names* of secrets that the task definition references at runtime.
 */

export const APP_ENVS = ['dev', 'beta', 'prod'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export function isAppEnv(value: unknown): value is AppEnv {
  return typeof value === 'string' && (APP_ENVS as readonly string[]).includes(value);
}

/** Port the API listens on inside the container (fixed by infra/docker/Dockerfile). */
export const CONTAINER_PORT = 8787;

/** Private RPC ports of the AWS Blockchain Node Runners stacks (docs/AWS_DEPLOYMENT.md section 1). */
export const NODE_RPC_PORTS = { solana: 8899, ethereum: 8545 } as const;

/** Writable paths inside the otherwise read-only container root filesystem. */
export const DATA_MOUNT_PATH = '/app/data';
export const TMP_MOUNT_PATH = '/tmp';

export interface LlmConfig {
  /** Secrets Manager secret (plain string) holding the Anthropic API key. Injected as ANTHROPIC_API_KEY. */
  readonly anthropicSecretName: string;
  /** Non-secret LLM settings. Only dev/beta have this block; prod has none at all. */
  readonly environment: Readonly<Record<string, string>>;
}

export interface RpcDefaults {
  readonly solana: string;
  readonly eth: string;
  /** True when the defaults are public endpoints that prod should not run on. */
  readonly publicFallback: boolean;
}

export interface EnvConfig {
  readonly appEnv: AppEnv;
  /** Fargate CPU units (1024 = 1 vCPU). */
  readonly cpu: 1024 | 2048;
  readonly memoryMiB: 2048 | 4096;
  /** Always 1: paper state and history are in-memory per task (ARCHITECTURE.md section 11, row 11). */
  readonly desiredCount: 1;
  /** Fargate Spot capacity (dev/beta only). */
  readonly spot: boolean;
  readonly logRetentionDays: 30 | 90;
  /** Placeholder CORS origin for beta/prod; `-c domainName=` overrides it. */
  readonly corsOrigin: string;
  readonly corsOriginIsPlaceholder: boolean;
  /** Metric-filter alarm on `feed_down` log lines (beta/prod). */
  readonly feedDownAlarm: boolean;
  readonly rpc: RpcDefaults;
  /** ECR repository used when `-c imageTag=` selects a prebuilt image instead of a local asset build. */
  readonly ecrRepositoryName: string;
  /** Non-secret environment variables for the API container. */
  readonly environment: Readonly<Record<string, string>>;
  /** LLM miner settings; `undefined` in prod (no LLM variables and no LLM secret). */
  readonly llm: LlmConfig | undefined;
}

const PUBLIC_RPC: RpcDefaults = {
  solana: 'https://api.mainnet-beta.solana.com',
  eth: 'https://ethereum-rpc.publicnode.com,https://eth.drpc.org',
  publicFallback: true,
};

const COMMON_ENV: Readonly<Record<string, string>> = {
  PORT: String(CONTAINER_PORT),
  HOST: '0.0.0.0',
  ACTIVE_CHAIN: 'solana',
  // JSONL history is off by default: the ephemeral volume mounted at /app/data is created root-owned by
  // Fargate, so enabling it needs `VOLUME ["/app/data"]` (owned by `app`) in the Dockerfile first.
  HISTORY_DIR: '',
};

function nodeHeap(memoryMiB: number): string {
  // ~75% of task memory so a leak crashes fast instead of swapping (docs/SECURITY.md section 3.13).
  return `--max-old-space-size=${Math.floor(memoryMiB * 0.75)}`;
}

export function configFor(appEnv: AppEnv): EnvConfig {
  switch (appEnv) {
    case 'dev':
      return {
        appEnv,
        cpu: 1024,
        memoryMiB: 2048,
        desiredCount: 1,
        spot: true,
        logRetentionDays: 30,
        corsOrigin: '*',
        corsOriginIsPlaceholder: false,
        feedDownAlarm: false,
        rpc: PUBLIC_RPC,
        ecrRepositoryName: 'arb',
        environment: {
          ...COMMON_ENV,
          APP_ENV: 'dev',
          LOG_LEVEL: 'debug',
          FEEDS: 'live',
          FEEDS_FALLBACK: 'simulated',
          GATE_MODE: 'lr-or-rules',
          NODE_OPTIONS: nodeHeap(2048),
        },
        llm: {
          anthropicSecretName: 'arb/dev/anthropic-api-key',
          environment: {
            LLM_PROVIDER: 'anthropic',
            LLM_MODEL: 'claude-opus-5-5',
            LLM_EFFORT: 'high',
            LLM_DAILY_BUDGET_USD: '5',
          },
        },
      };
    case 'beta':
      return {
        appEnv,
        cpu: 1024,
        memoryMiB: 2048,
        desiredCount: 1,
        spot: true,
        logRetentionDays: 30,
        corsOrigin: 'https://beta.example.com',
        corsOriginIsPlaceholder: true,
        feedDownAlarm: true,
        rpc: PUBLIC_RPC,
        ecrRepositoryName: 'arb',
        environment: {
          ...COMMON_ENV,
          APP_ENV: 'beta',
          LOG_LEVEL: 'info',
          FEEDS: 'live',
          FEEDS_FALLBACK: 'simulated',
          GATE_MODE: 'lr-or-rules',
          NODE_OPTIONS: nodeHeap(2048),
        },
        llm: {
          anthropicSecretName: 'arb/beta/anthropic-api-key',
          environment: {
            LLM_PROVIDER: 'anthropic',
            LLM_MODEL: 'claude-opus-5-5',
            LLM_EFFORT: 'high',
            LLM_DAILY_BUDGET_USD: '10',
          },
        },
      };
    case 'prod':
      return assertProdInvariants({
        appEnv,
        cpu: 2048,
        memoryMiB: 4096,
        desiredCount: 1,
        spot: false,
        logRetentionDays: 90,
        corsOrigin: 'https://arb.example.com',
        corsOriginIsPlaceholder: true,
        feedDownAlarm: true,
        rpc: PUBLIC_RPC,
        ecrRepositoryName: 'arb',
        environment: {
          ...COMMON_ENV,
          APP_ENV: 'prod',
          LOG_LEVEL: 'info',
          FEEDS: 'live',
          FEEDS_FALLBACK: 'none',
          GATE_MODE: 'lr',
          LR_THRESHOLD_BPS: '2',
          NOTIONAL_USD: '1000',
          MIN_NET_BPS: '5',
          NODE_OPTIONS: nodeHeap(4096),
        },
        llm: undefined,
      });
  }
}

/** True for any variable name that would enable or configure the LLM miner. */
export function isLlmVariable(name: string): boolean {
  return name.startsWith('LLM_') || name.startsWith('ANTHROPIC');
}

/**
 * cdk-nag-style guard (without the dependency): the prod configuration can never carry LLM settings,
 * a simulated fallback, a non-`lr` gate or more than one task. Throws at synth time.
 */
export function assertProdInvariants(config: EnvConfig): EnvConfig {
  if (config.appEnv !== 'prod') return config;
  const problems: string[] = [];
  if (config.llm !== undefined)
    problems.push('prod must not have an LLM block (no secret, no variables)');
  if (config.spot) problems.push('prod must not run on Fargate Spot');
  if (config.desiredCount !== 1) problems.push('desiredCount must be 1');
  if (config.environment.GATE_MODE !== 'lr') problems.push('GATE_MODE must be lr');
  if (config.environment.FEEDS !== 'live') problems.push('FEEDS must be live');
  if (config.environment.FEEDS_FALLBACK !== 'none') problems.push('FEEDS_FALLBACK must be none');
  if (config.environment.APP_ENV !== 'prod') problems.push('APP_ENV must be prod');
  for (const name of Object.keys(config.environment)) {
    if (isLlmVariable(name)) problems.push(`prod environment contains ${name}`);
  }
  if (problems.length > 0) throw new Error(`invalid prod configuration: ${problems.join('; ')}`);
  return config;
}
