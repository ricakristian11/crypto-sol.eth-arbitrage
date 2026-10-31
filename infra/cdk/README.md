# infra/cdk — AWS deployment (ECS Fargate, one service per environment)

Spec: `docs/AWS_DEPLOYMENT.md` §2; checklist: `docs/SECURITY.md` §3.12–3.13. Paper trading only: the task
role has **no** IAM permissions and nothing here can hold a key or broadcast a transaction. The stack: VPC,
ECS cluster (Container Insights), one ARM64 Fargate task (read-only root FS, `app` user, `init`, capabilities
dropped, ephemeral `/app/data` and `/tmp`), ALB (`/api/health`, sticky `/ws`, circuit breaker with rollback,
`desiredCount: 1`, no autoscaling: paper state is per task), log group (30 d dev/beta, 90 d prod), alarms (ALB
5xx rate > 5 %, unhealthy host, beta/prod `feed_down` log lines). `HISTORY_DIR` is empty (JSONL off): Fargate
mounts `/app/data` root-owned; enabling it needs `VOLUME ["/app/data"]` owned by `app` in the Dockerfile.

## Commands (from `infra/cdk`; AWS credentials + `AWS_REGION` in the shell)

```
pnpm exec cdk bootstrap aws://<account>/<region>          # once per account/region
pnpm exec cdk synth  -c env=dev                            # review; env-agnostic without credentials (CI)
pnpm exec cdk deploy -c env=prod -c certificateArn=... -c domainName=arb.example.com -c nodeSecurityGroupId=sg-... \
  -c solanaRpcUrl=http://10.0.1.10:8899 -c ethRpcUrl=http://10.0.1.11:8545      # ALB URL in the outputs
```

`cdk deploy` builds `infra/docker/Dockerfile` for `linux/arm64` with the local Docker daemon; synth never needs
Docker (`pnpm test` synthesizes all three environments). CI: push `arb:<git-sha>` to an ECR repository named
`arb` and deploy with `-c imageTag=<git-sha>`. **No `certificateArn` means plain HTTP on port 80** (synth
warns); acceptable only for a throw-away dev stack.

## Context keys (`-c key=value`)

| key                         | effect                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| `env`                       | `dev` \| `beta` \| `prod` (default `dev`); selects `lib/config.ts` row and stack name `arb-<env>` |
| `vpcId`                     | import an existing VPC (needs credentials); otherwise a 2-AZ VPC with one NAT gateway is created  |
| `certificateArn`            | ACM certificate → HTTPS :443 with HTTP→HTTPS redirect                                             |
| `domainName`                | sets `CORS_ORIGIN=https://<domainName>`; create the DNS record yourself (output `CorsOrigin`)     |
| `imageTag`                  | deploy `arb:<imageTag>` from ECR instead of building the Dockerfile locally                       |
| `nodeSecurityGroupId`       | node SG from the Node Runners stacks; adds ingress from the app SG on 8899 and 8545               |
| `availabilityZone`          | pin the task to the nodes' AZ (prod; needs credentials)                                           |
| `solanaRpcUrl`, `ethRpcUrl` | keyless RPC endpoints (private node URLs) as plain variables                                      |
| `rpcSecretArn`              | JSON secret with `SOLANA_RPC_URL` / `ETH_RPC_URL` fields for keyed hosted RPC                     |
| `secretsKmsKeyArn`          | customer-managed KMS key of the secrets (adds `kms:Decrypt` to the execution role)                |

## Secrets

Create them before the first deploy; only the execution role may read them (`GetSecretValue` on those ARNs):

```
aws secretsmanager create-secret --name arb/dev/anthropic-api-key --secret-string 'sk-ant-...'   # dev and beta only
aws secretsmanager create-secret --name arb/prod/rpc --secret-string '{"SOLANA_RPC_URL":"...","ETH_RPC_URL":"..."}'
```

Prod has **no** `ANTHROPIC_API_KEY`, `LLM_*` variable or LLM secret; `assertProdInvariants` (`lib/config.ts`)
and `test/synth.test.ts` fail the synth otherwise. Rotate in Secrets Manager, then force a new deployment.

## Connecting to the Node Runners stacks (`docs/AWS_DEPLOYMENT.md` §1)

1. Deploy the Solana and Ethereum blueprints in the same region and AZ, ideally into this stack's VPC.
2. Allow output `AppSecurityGroupId` (export `arb-<env>-app-sg`) on the node SGs for 8899/8545, or pass `-c nodeSecurityGroupId=`.
3. Pass the private endpoints with `-c solanaRpcUrl=` / `-c ethRpcUrl=` and the AZ with `-c availabilityZone=`.

## Cost (approximate, us-east-1, Oct 2026; see `docs/AWS_DEPLOYMENT.md` §4)

dev/beta ≈ $12 (Spot task) + $35 (NAT) + $20 (ALB) per month; prod ≈ $60 (task) + NAT + ALB; own nodes add $570 (Ethereum) and $2,000–3,300 (Solana).
