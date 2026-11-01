# ADR-0006: ECS Fargate for the app, AWS Blockchain Node Runners for the nodes, CDK for infra

**Status**: accepted · **Date**: 2026-10-31

## Decision

- App (API + dashboard in one image) runs on ECS Fargate, one service per environment (dev, beta, prod),
  defined in `infra/cdk` (TypeScript, so it type-checks and `cdk synth` is a test).
- Solana and Ethereum RPC nodes are deployed with the AWS Blockchain Node Runners blueprints (official AWS
  samples, CDK-based), in the same VPC/AZ as the app for latency. The specifics (instance types, storage,
  cost) are in `docs/AWS_DEPLOYMENT.md`, with managed RPC providers as the cheap alternative.

## Why not Amazon Managed Blockchain or Copilot

Amazon Managed Blockchain stopped accepting new customers on 2026-10-29 and ends support in September 2027,
and never offered Solana. AWS Copilot CLI reached end of support on 2026-06-12. The current AWS guidance is
self-managed nodes via Node Runners and ECS (Express Mode or CDK constructs) for services.

## Consequences

No Kubernetes to operate for a small system; everything is reproducible from the repo; node blueprints are
maintained by AWS rather than re-implemented here.
