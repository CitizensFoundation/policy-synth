# @policysynth/agents

The `@policysynth/agents` package is a core component of the Policy Synth ecosystem, designed to facilitate complex decision-making processes through a network of intelligent agents. This toolkit leverages the combined capabilities of GPT-4, GPT-3.5, and custom algorithms to analyze, evolve, and propose solutions to policy challenges.

## API Documentation

[API Documentation for Policy Synth Agents](https://github.com/CitizensFoundation/policy-synth/blob/main/agents/docs/README.md)

## Example Policy Synth Agent Configuration

![Policy Synth Agent Configuration](https://github.com/CitizensFoundation/policy-synth/assets/43699/6956d011-4899-4d5e-ab59-b75556982f44)

The configuration diagram above illustrates the flow and interaction between different agent types within Policy Synth, highlighting the extensive capabilities from problem setup to solution evolution.

## Features

- A diverse set of agents, each specializing in various aspects of the policy synthesis process.
- Integration with advanced AI models like GPT-4 and GPT-3.5 for data processing and analysis.
- Genetic algorithms for evolving solutions across generations.
- Tools for engaging with stakeholders and incorporating mass public input.


## Getting Started

To get started with `@policysynth/agents`, install the package using npm:

```bash
npm install @policysynth/agents
```

## Optional Parallel web search

Set `PS_SEARCH_PROVIDER=parallel` in the agents environment and restart to use
[Parallel web search](https://docs.parallel.ai/integrations/mcp/quickstart)
in `BaseSearchWebAgent`. Each search sends the query to Parallel and identifies
the package as `policysynth-agents/<version>` for aggregate usage measurement.
Keep sensitive information out of queries.

Anonymous search is free and rate limited. It uses no key or sign-in and
never retries or switches to a paid provider. Date filters and sorting are
unsupported and fail before sending a query. This setting does not enable
page fetching or change the AI search dispatcher.

Restore your previous setting or unset the variable and restart. Automatic
selection still tries Google, Bing and Firecrawl in order and requires a key.
Keenable remains an explicit choice with its own key.
