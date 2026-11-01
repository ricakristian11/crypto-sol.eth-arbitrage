# Playbook: deploy

See `docs/AWS_DEPLOYMENT.md` and `infra/cdk/README.md` for the full picture. Short version:

1. `docker build -f infra/docker/Dockerfile -t arb:local .` (build context = repo root; one image: the API serves
   the built dashboard from `WEB_DIST=/app/public`, runs as `app`, exposes 8787, health check on `/api/health`).
2. Local: `docker compose -f infra/docker/docker-compose.yml up --build` (dev profile: simulated feeds, mock LLM,
   `SIM_SEED=42`; uncomment `env_file` for live feeds + Claude).
3. AWS: `cd infra/cdk && pnpm exec cdk synth -c env=dev` → review → `pnpm exec cdk deploy -c env=dev`
   (`-c env=beta|prod`; prod wants `-c certificateArn=` and `-c domainName=`, otherwise the ALB is plain HTTP and
   `CORS_ORIGIN` stays a placeholder). The stack (`infra/cdk/lib/arb-stack.ts`, per-environment values in
   `lib/config.ts`) injects `APP_ENV`, `FEEDS`, `FEEDS_FALLBACK`, `GATE_MODE`, `CORS_ORIGIN`, `TRUST_PROXY` and, in
   dev/beta only, `LLM_*` plus `ANTHROPIC_API_KEY` from Secrets Manager (`arb/<env>/anthropic-api-key`). Prod has no
   LLM variable or secret; `test/synth.test.ts` fails otherwise. `cdk synth` for all three environments runs in `pnpm test`.
4. Nodes: follow the AWS Blockchain Node Runners blueprints for Solana / Ethereum (links in the AWS doc) and pass
   the private endpoints in the same AZ with `-c solanaRpcUrl=` / `-c ethRpcUrl=` (or `-c rpcSecretArn=` for keyed
   hosted RPC) and `-c nodeSecurityGroupId=`.
5. Rotate secrets in Secrets Manager, then force a new deployment; never put them in task definitions or images.
