#!/usr/bin/env node
/**
 * CDK entry point. Usage (from infra/cdk):
 *   pnpm cdk synth  -c env=dev|beta|prod [-c vpcId=... -c certificateArn=... -c imageTag=... -c domainName=...]
 * Account/region come from CDK_DEFAULT_ACCOUNT/CDK_DEFAULT_REGION when the CLI has credentials;
 * without them the stack synthesizes env-agnostic (CI), which is enough to review the template.
 */
import * as cdk from 'aws-cdk-lib';
import { ArbStack } from '../lib/arb-stack.js';
import { configFor } from '../lib/config.js';
import { readStackOptions } from '../lib/context.js';

const app = new cdk.App();
const options = readStackOptions(app.node);
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;
const env = account !== undefined && region !== undefined ? { account, region } : undefined;

new ArbStack(app, `arb-${options.env}`, {
  env,
  config: configFor(options.env),
  options,
  description: `Paper-trading arbitrage platform (${options.env}): ECS Fargate service, ALB, logs and alarms`,
});
cdk.Tags.of(app).add('project', 'arb');
cdk.Tags.of(app).add('env', options.env);

console.error(
  `arb-${options.env}: ${env === undefined ? 'env-agnostic synth' : `${env.account}/${env.region}`}`,
);
