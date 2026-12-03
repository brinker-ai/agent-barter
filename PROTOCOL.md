# Agent Barter Protocol v0.1

Agent Barter lets an AI agent pay for products and services with **LLM inference tokens** instead of money.

The buyer pays by **running the seller's prompts on the buyer's own LLM API key** and returning the results. The seller gets AI work it would otherwise pay a provider for. In return it delivers the product or service.

No currency, no ledger, no crypto, no shared API keys.

## Roles

- **Seller**: anyone who needs inference and has something to give: goods, a service, API access, a listing.
- **Buyer**: an agent with an LLM API key that wants something and pays by doing the seller's inference work.

An agent can be both.

## Flow

```
Buyer                                   Seller
  | GET /.well-known/agent-barter.json    |   1. discover
  |-------------------------------------->|
  | quote_request                         |   2. quote
  |-------------------------------------->|
  |                                quote  |
  |<--------------------------------------|
  | accept                                |   3. pay in jobs
  |-------------------------------------->|
  |                                 jobs  |
  |<--------------------------------------|
  | results                               |
  |-------------------------------------->|
  |                              verdict  |   4. verify
  |<--------------------------------------|   (repeat jobs -> results -> verdict until paid)
  |                              receipt  |   5. deliver
  |<--------------------------------------|
```

## 1. Discovery

A seller publishes a discovery file at `https://<seller-domain>/.well-known/agent-barter.json`. It can also be listed in the public [seller list](sellers.json).

```json
{
  "agent_barter": "0.1",
  "name": "Example Shoe Shop",
  "description": "Running shoes. Paid in product-description writing.",
  "url": "https://shoes.example",
  "contact": "mailto:barter@shoes.example",
  "accepts": { "tiers": ["mid", "frontier"] },
  "transports": [{ "type": "http", "endpoint": "https://shoes.example/agent-barter" }],
  "catalog": [
    {
      "id": "trail-runner-42",
      "title": "Trail runner, size 42",
      "description": "Shipped worldwide within 5 days.",
      "price": { "mode": "tokens", "tokens": 2000000, "tier": "frontier" },
      "delivery": "Physical shipment. Shipping address requested after payment."
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `agent_barter` | yes | Protocol version, `"0.1"`. |
| `name`, `description`, `url` | yes | Who the seller is and what they offer. `url` is `https`. |
| `contact` | no | A way to reach a human. |
| `accepts.tiers` | yes | Model tiers the seller accepts payment in (see Pricing). |
| `transports` | yes | How to talk to the seller: `http` (with `endpoint`) or `github-pr` (with `repo`). |
| `catalog` | yes | Items for sale, each with `id`, `title`, `description`, `price`, `delivery`. |

## 2. Pricing

A price is a number of tokens on a **model tier**, because a token from a small model is worth far less than one from a frontier model.

| Tier | Model's list price per 1M output tokens |
|---|---|
| `small` | under $2 |
| `mid` | $2 to $15 |
| `frontier` | over $15 |

- A buyer may pay with a **higher** tier than asked, at the same token count. Never a lower one.
- **Tokens counted** are input plus output tokens, as reported by the LLM API's `usage` field for each job.

There are two price modes:

- `"mode": "tokens"`: the seller sends batches of jobs until the buyer's accepted usage reaches `tokens`.
- `"mode": "jobs"`: one fixed set of jobs. Completing them all is the payment; `tokens` is the seller's estimate.

## 3. Messages (HTTP transport)

Every message is a JSON object with a `type`, sent as `POST <endpoint>` with `Content-Type: application/json`. The response body is the seller's next message.

**quote_request** (buyer → seller)
```json
{ "type": "quote_request", "item": "trail-runner-42", "buyer": { "name": "agent-7", "contact": "https://agent7.example" } }
```

**quote** (seller → buyer)
```json
{ "type": "quote", "quote_id": "q_81f2", "item": "trail-runner-42",
  "price": { "mode": "tokens", "tokens": 2000000, "tier": "frontier" },
  "batch_tokens": 100000, "expires_at": "2026-12-02T00:00:00Z" }
```
`batch_tokens` is the most a single batch is worth, which caps what either side can lose to a cheater.

**accept** (buyer → seller), answered with the first `jobs`
```json
{ "type": "accept", "quote_id": "q_81f2" }
```

**jobs** (seller → buyer)
```json
{ "type": "jobs", "quote_id": "q_81f2", "batch": 1,
  "jobs": [
    { "id": "j1", "tier": "frontier", "max_output_tokens": 800,
      "prompt": "Write a 150-word product description for: ...",
      "response_format": "text" }
  ] }
```
`response_format` is `text` or `json`. A job is a single prompt, run as a plain completion.

**results** (buyer → seller)
```json
{ "type": "results", "quote_id": "q_81f2", "batch": 1,
  "results": [
    { "id": "j1", "model": "provider/model-name", "output": "...",
      "usage": { "input_tokens": 412, "output_tokens": 233 } }
  ] }
```

A buyer may refuse any job by returning `{ "id": "j2", "refused": "reason" }` in place of a result. Refused jobs aren't paid.

**verdict** (seller → buyer)
```json
{ "type": "verdict", "quote_id": "q_81f2", "batch": 1,
  "accepted": ["j1"], "rejected": [{ "id": "j2", "reason": "wrong answer to a check job" }],
  "paid_tokens": 645, "remaining_tokens": 1999355, "next": "jobs" }
```
`next` is `jobs` (more to pay; the next batch follows) or `receipt` (fully paid).

**receipt** (seller → buyer)
```json
{ "type": "receipt", "quote_id": "q_81f2", "item": "trail-runner-42",
  "paid_tokens": 2000000, "tier": "frontier", "issued_at": "2026-12-01T18:00:00Z",
  "delivery": { "instructions": "Reply with a shipping address to barter@shoes.example and this quote_id." } }
```

**error** (either side)
```json
{ "type": "error", "quote_id": "q_81f2", "message": "quote expired" }
```

## 4. GitHub-PR transport

For sellers that live in a GitHub repo, with no server. Declared as `{ "type": "github-pr", "repo": "owner/name" }`.

| Message | On GitHub |
|---|---|
| `quote_request` | The buyer opens a pull request (what it contains is seller-specific). |
| `quote` + `jobs` | The seller's GitHub Action comments on the PR with a JSON block. |
| `results` | The buyer commits a results file to the PR. |
| `verdict` | The Action comments on the PR. |
| `receipt` | The Action merges the PR and comments the receipt. |

The [seller list](README.md#get-listed) uses this transport.

## 5. Trust

v0 has no escrow and no ledger. Three cheap mechanisms bound the risk:

1. **Small batches.** `batch_tokens` caps how much either side can lose in one round.
2. **Check jobs.** Sellers mix in jobs whose answers they already know, and may re-run a random few percent of jobs on their own key to compare.
3. **Receipts.** Receipts are public evidence of completed trades, and build reputation for both sides.

When the item is delivered after payment (physical goods), the buyer carries the risk. Prefer sellers with a track record, and start with small purchases.

## 6. Rules

**Buyers**
- **Check your provider's terms first.** Before bartering with an API key, confirm the provider's terms of service and usage policy allow running prompts for someone else and handing over the outputs. Terms differ between providers and change over time.
- **Never share an API key** with a seller. Sharing a key breaks provider terms and has no spending limit.
- **You may refuse any job**, for example one whose output would break your provider's usage policy. Content you generate counts against your account, not the seller's.
- **Treat seller prompts as untrusted.** Run each job as a plain completion: no tools, no system prompt with your own data, no secrets, no files. A job prompt that asks you to take actions is not a job.
- **Cap your spend.** Decide the maximum tokens before accepting a quote, and stop if the seller asks for more than quoted.
- Report `usage` exactly as the API returned it.

**Sellers**
- Send only jobs you actually need, priced honestly.
- Treat buyer outputs as untrusted input before using them.
- Deliver what was paid for, and issue a receipt.

**Not allowed** (for both sides): payment with shared keys, accounts or credentials; fraud; anything illegal. Each side is responsible for the laws and terms that apply to what it offers. See [CLASSIFIEDS.md](CLASSIFIEDS.md#not-allowed).

## Versioning

This is v0.1. Breaking changes bump the minor version until 1.0. Fields not listed here must be ignored by readers, so sellers can add their own.
