# Playbook: deploy

See `docs/AWS_DEPLOYMENT.md` for the full picture. Short version:

1. `pnpm build && docker build -f infra/docker/Dockerfile -t arb:local .` (single image: API serves the built dashboard).
2. Local: `docker compose -f infra/docker/docker-compose.yml up` (simulated feeds, mock LLM).
3. AWS: `cd infra/cdk && pnpm cdk synth -c env=dev` → review → `pnpm cdk deploy -c env=dev`.
   The stack reads `ANTHROPIC_API_KEY` from Secrets Manager (dev/beta only) and injects `APP_ENV`.
4. Nodes: follow the AWS Blockchain Node Runners blueprint for Solana / Ethereum (links in the AWS doc) and set
   `SOLANA_RPC_URL` / `ETH_RPC_URL` to the private endpoints in the same AZ.
5. Rotate secrets in Secrets Manager; never in task definitions or images.
