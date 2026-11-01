# ADR-0001: One TypeScript monorepo for engine, feeds, LLM, API, dashboard and infra

**Status**: accepted · **Date**: 2026-10-31

## Context

The original 2021 project was a mix of C++ (equities, latency-focused) and ad-hoc scripts for on-chain
arbitrage. This rebuild is a portfolio piece whose point is the end-to-end flow and the LLM integration,
not raw execution latency, and it must be easy for coding agents and reviewers to navigate.

## Decision

A pnpm workspace in TypeScript (Node 22, ESM, strict). Solana and Ethereum client libraries, the Anthropic
SDK, Fastify, React and AWS CDK all have first-class TypeScript support, so one language covers the whole
stack and one test runner (vitest) covers everything except the browser e2e (Playwright).

## Consequences

- One toolchain, one lint config, shared types between server and dashboard (`@arb/core/wire`).
- Latency-critical paths (quote parsing, opportunity scan) stay allocation-light but are not micro-optimised;
  the README explains where a C++/Rust hot path would go in a production system.
