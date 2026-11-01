# Deploying on AWS

This document answers two questions: **which AWS product runs the Solana and Ethereum nodes**, and **how the
application is deployed** as a dev/beta environment (model selection, LLM miner on) and a prod cluster
(linear-regression gate only). All prices are approximate on-demand us-east-1 figures gathered in October 2026
from third-party price aggregators because the AWS pricing pages were not reachable from the build
environment. Verify them in the AWS Pricing Calculator before committing to a budget.

## 1. Nodes: AWS Blockchain Node Runners (not Amazon Managed Blockchain)

**Do not plan on Amazon Managed Blockchain (AMB).** According to the AWS documentation pages for the service, AMB
Access (Ethereum, Bitcoin, Polygon), AMB Query and the Hyperledger Fabric service stopped accepting new customers on
**2026-10-29** and reach end of support at the **end of September 2027** (the AWS hosts were not reachable from the
build environment, so this was confirmed from the documentation text as surfaced by search rather than fetched
directly; verify at `docs.aws.amazon.com/managed-blockchain`). There was never an AMB offering for Solana. AWS's own
migration guidance points to self-managed nodes built with open-source infrastructure as code.

The supported path is **AWS Blockchain Node Runners** (`github.com/aws-samples/aws-blockchain-node-runners`),
an AWS-samples CDK application (MIT-0) with per-protocol npm _blueprints_: `aws-bnr-blueprint-solana` and
`aws-bnr-blueprint-ethereum`. Each blueprint provisions EC2, storage, security groups, snapshot download,
systemd services, CloudWatch dashboards, optional HA (Auto Scaling group behind an internal ALB) and
traffic shaping. It is actively maintained (commits in October 2026).

### 1.1 Solana RPC node

Official Anza requirements for an RPC node: 16 cores / 32 threads or more at 2.8 GHz+ with AVX2, 256 GB RAM
(512 GB if you enable all account indexes), separate NVMe volumes for ledger and accounts (accounts 1 TB+,
ledger 1 TB+, snapshots 500 GB+), 1 Gbit/s symmetric network. Docker is not supported for mainnet.

Node Runners Solana blueprint (v2.1.0) recommendations, mainnet-beta, RPC only:

| Profile                        | Instance        | vCPU / RAM  | Local NVMe  | Approx. cost          |
| ------------------------------ | --------------- | ----------- | ----------- | --------------------- |
| Base RPC, best (default)       | `i7ie.12xlarge` | 48 / 384 GB | 4 × 7.5 TB  | ≈ $6.24/h ≈ $4,550/mo |
| Base RPC, cost-effective       | `i7i.12xlarge`  | 48 / 384 GB | 3 × 3.75 TB | ≈ $4.53/h ≈ $3,300/mo |
| ARM budget (slower for Solana) | `i8g.8xlarge`   | 32 / 256 GB | 2 × 3.75 TB | ≈ $2.75/h ≈ $2,000/mo |
| Extended RPC (account indexes) | `i7ie.18xlarge` | 72 / 576 GB | 6 × 7.5 TB  | ≈ $9.4/h              |
| Devnet dev box                 | `i7i.2xlarge`   | 8 / 64 GB   | NVMe        | ≈ $550/mo             |

Storage today: ledger ≈ 1.5 TB (+50 GB/month), accounts ≈ 400 GB (+10 GB/month). Use instance-store NVMe
(≈ 17k IOPS, included in the price); EBS `io2` at the required IOPS would cost ≈ $1,900/month for storage alone.
Instance store is ephemeral: a stopped node re-syncs from a snapshot (the blueprint automates this).

Sample `.env` for the blueprint (copy from `node_modules/aws-bnr-blueprint-solana/samples/`):

```
BLOCKCHAIN_PROTOCOL=solana
BC_NETWORK=mainnet-beta
CLIENT_CONFIG=agave-4.3.0-rpc-base.sh
INSTANCE_TYPE=i7i.12xlarge
CPU_TYPE=x86_64
DEPLOYMENT_MODE=single-node          # or ha-nodes with HA_NUMBER_OF_NODES=2
TRAFFIC_SHAPING_ENABLED=true         # caps egress; unshaped mainnet RPC ≈ 150 TiB/month, 40 Mbit ≈ 0.4 TiB
TRAFFIC_SHAPING_RATE_MBIT=40
TRAFFIC_SHAPING_MAX_BLOCKS_BEHIND=10  # shaping relaxes if the node falls behind
AWS_AZ=us-east-1a                    # same AZ as the ECS tasks (section 3)
```

Base RPC (no account indexes) is sufficient for this project: venue prices come from DEX REST/quote APIs and the
node is used for `getRecentPrioritizationFees`, `getLatestBlockhash` and health. Only switch to the extended
profile if you add `getProgramAccounts`-based pool reads.

### 1.2 Ethereum full node

ethereum.org recommends 4+ cores, 32 GB RAM, 4 TB NVMe (EIP-7870 guidance) and 50/15 Mbit/s; a pruned
snap-synced Geth is ≈ 650 GB and grows ≈ 14 GB/week, consensus clients add ≈ 200 GB.

Node Runners Ethereum blueprint (v2.0.0) default, mainnet full node, `geth` + `lighthouse`:

| Profile             | Instance                                 | Storage                          | Approx. cost                                     |
| ------------------- | ---------------------------------------- | -------------------------------- | ------------------------------------------------ |
| Full node (default) | `r7g.2xlarge` (Graviton, 8 vCPU / 64 GB) | 2.5 TB gp3, 8 000 IOPS, 700 MB/s | ≈ $313/mo instance + ≈ $255/mo EBS ≈ **$570/mo** |
| Full node HA        | 2 × `r7g.2xlarge` behind an internal ALB | 2 × 2.5 TB gp3                   | ≈ $1,150/mo                                      |
| Archive             | `i8g.4xlarge` (16 vCPU / 128 GB)         | 3.75 TB local NVMe               | ≈ $1,000/mo                                      |

Sample `.env`:

```
BLOCKCHAIN_PROTOCOL=ethereum
BC_NETWORK=mainnet
CLIENT_CONFIG=geth-1.17.7-lighthouse-8.2.2-full.yml
INSTANCE_TYPE=r7g.2xlarge
CPU_TYPE=ARM_64
ETH_CONSENSUS_SUPERNODE=false         # PeerDAS supernode adds 0.5–0.7 TB of blobs; not needed
ETH_CHECKPOINT_SYNC_URL=https://beaconstate.ethstaker.cc
AWS_AZ=us-east-1a
```

Checkpoint sync brings the node up in 6–24 h. Nethermind (`nethermind-2.0.0-teku-26.8.0-full.yml`) and Besu
(`besu-26.8.1-teku-26.8.0-full.yml`) are drop-in full-node alternatives via `CLIENT_CONFIG`; the blueprint ships Reth and
Erigon only as _archive_ configurations. The package default volume (3 072 GiB / 16 000 IOPS) is larger than the
README recommendation above; use the sample `.env` values. `ETH_CONSENSUS_SUPERNODE` accepts `true` / `semi` / `false`.

**Cheap dev/beta node:** the blueprint's Hoodi testnet profile (`r7g.xlarge`, 200 GB gp3, ≈ 125 GB used, syncs in about
an hour) is a good way to exercise the Ethereum adapter end to end before paying for mainnet.

### 1.3 Deploying a blueprint

```
git clone https://github.com/aws-samples/aws-blockchain-node-runners && cd aws-blockchain-node-runners
npm install
cp node_modules/aws-bnr-blueprint-solana/samples/.env-mainnet-beta-rpc .env   # edit as above
npx cdk bootstrap aws://<account>/<region>
npx cdk deploy --all --json --outputs-file deploy-output-solana.json
```

Repeat with the Ethereum sample. The stack outputs the private RPC endpoint (`http://<ip>:8899` for Solana,
`http://<ip>:8545` for Ethereum). Put those in `SOLANA_RPC_URL` / `ETH_RPC_URL` for the prod service.

### 1.4 Cheap path (no self-hosted nodes)

| Provider  | Chains            | Free tier (Oct 2026, from provider pages)                                                                                                             | Notes                                           |
| --------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Alchemy   | Solana + Ethereum | 30M compute units/month, ≈ 15–25 req/s                                                                                                                | covers both chains for dev/beta                 |
| Helius    | Solana            | 1M credits/month, 10 req/s                                                                                                                            | best Solana WebSocket support; Developer $49/mo |
| dRPC      | both              | 210M CU / 30 days on public nodes                                                                                                                     | slower public pool                              |
| QuickNode | both              | 10M credits, 15 req/s **trial (1 month)**                                                                                                             | then Build $49/mo                               |
| Public    | both              | `api.mainnet-beta.solana.com` 100 req/10 s/IP (40 per method); `ethereum-rpc.publicnode.com`, `eth.drpc.org`, `public.1rpc.io/eth` unpublished limits | fine for dev, not for prod                      |

Dev/beta can run entirely on free tiers. "Small prod" = Helius Developer + Alchemy pay-as-you-go. "Full prod"
= Node Runners in the same AZ as the application for single-digit-millisecond RPC latency, which is the point of
running your own nodes for an arbitrage bot.

## 2. Application: ECS Fargate, one service per environment

|               | dev/beta                                                                                                               | prod                                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compute       | 1 Fargate task, 1 vCPU / 2 GB (ARM), Fargate Spot allowed ≈ $36/mo                                                     | 1 Fargate task, 2 vCPU / 4 GB, `desiredCount: 1` with fast replacement (paper state and history are in-memory per task, so replicas would diverge; see ARCHITECTURE §11 row 11) |
| Env           | `APP_ENV=dev` or `beta`, `GATE_MODE=lr-or-rules`, `LLM_PROVIDER=anthropic`, `LLM_MODEL` switchable via SSM parameter   | `APP_ENV=prod`, `GATE_MODE=lr`; **no LLM secret or variables at all**                                                                                                           |
| Secrets       | `ANTHROPIC_API_KEY`, RPC URLs/keys in Secrets Manager (customer-managed KMS key)                                       | RPC URLs in Secrets Manager                                                                                                                                                     |
| Feeds         | `FEEDS=live`, `FEEDS_FALLBACK=simulated` (badged)                                                                      | `FEEDS=live`, `FEEDS_FALLBACK=none`                                                                                                                                             |
| Ingress       | ALB + HTTPS (ACM), `/ws` sticky                                                                                        | ALB + HTTPS, WAF optional                                                                                                                                                       |
| Observability | CloudWatch logs (JSON), EMF metrics (`feed_status`, `opportunities`, `paper_pnl`), alarms: feed down > 5 min, 5xx rate | same + alarm on `llm_*` metrics absent (they must be)                                                                                                                           |
| Placement     | any AZ                                                                                                                 | **same AZ as the Node Runners stack** (single-AZ subnet in `awsvpcConfiguration`)                                                                                               |

Why not EKS: a $73/month control plane and Kubernetes operations for one or two services buys nothing here.
Why not AWS Copilot: it reached end of support on 2026-06-12 (stated in its own README) and the repo is archived; the
current zero-IaC alternative is **ECS Express Mode** (Fargate service with ALB and HTTPS), and the IaC alternative is
CDK `aws-ecs-patterns` L3 constructs.
This repo uses CDK because the nodes are CDK too and the app is TypeScript (`infra/cdk`).

```
cd infra/cdk
pnpm cdk synth  -c env=dev     # review
pnpm cdk deploy -c env=dev     # ALB URL in outputs
pnpm cdk deploy -c env=prod
```

The CDK app (`infra/cdk/lib/arb-stack.ts`) builds: VPC (or imports `VPC_ID`), ECS cluster, Fargate task from
`infra/docker/Dockerfile` (one image: API serves the built dashboard), ALB with health check `/api/health`,
log group, Secrets Manager references, and per-environment env vars derived from `docs/ENVIRONMENTS.md`.
`cdk synth` is part of `pnpm test` (`infra/cdk/test/synth.test.ts`) so the stacks cannot drift from the code.

## 3. Latency notes (why "local nodes")

Jupiter's API gateway runs on AWS in us-east-1, us-west-2, eu-central-1, ap-southeast-1, ap-northeast-1 and
sa-east-1; deploying in one of those regions (us-east-1 is the default here) keeps quote latency low.

The original 2021 project ran nodes on a VPS to cut RPC round-trips. On AWS the equivalent is: nodes and app in
the same VPC and AZ (sub-millisecond network), app reads `getRecentPrioritizationFees` / `eth_feeHistory`
from its own node, and DEX quotes come from the aggregator APIs with the node as the fallback for on-chain
reads. Traffic shaping on the Solana node is mandatory unless you budget for 100–200 TiB/month of egress.

## 4. Cost summary (approximate, Oct 2026)

| Setup                                                        | Monthly                                                           |
| ------------------------------------------------------------ | ----------------------------------------------------------------- |
| dev/beta on free RPC tiers, 1 Fargate task                   | ≈ $40 + Anthropic usage (budget-capped by `LLM_DAILY_BUDGET_USD`) |
| prod on hosted RPC (Helius Developer + Alchemy PAYG), 1 task | ≈ $120–200                                                        |
| prod with own Ethereum full node                             | + ≈ $570                                                          |
| prod with own Solana RPC node                                | + ≈ $2,000 (ARM) to $3,300 (x86)                                  |
