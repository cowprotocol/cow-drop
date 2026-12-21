# `@cowprotocol/cow-drop-sdk` API

The full function reference, and the things worth knowing before you use them. Install and build
instructions are in the [README](README.md).

## The 30-second version

```ts
import { compileRecipe, buildActivateTx, twapOnArrival } from '@cowprotocol/cow-drop-sdk'

// 1. Describe what should happen to the money.
const recipe = twapOnArrival({
  chainId: 100,
  owner: '0xYourAddress',            // can always recover the funds
  sellToken: WXDAI,
  buyToken: COW,
  parts: 12,
  partDuration: 3600,                // one part per hour
  limitPrice: { price: '45', sellDecimals: 18, buyDecimals: 18 },
  minAmount: 1000n * 10n ** 18n,     // refuse to start on a part-delivered balance
})

// 2. Get the address. Nothing is deployed yet; this is pure computation.
const { address, setupData, deployment } = compileRecipe(recipe)

// 3. Send funds to `address` — bridge, exchange withdrawal, plain transfer.

// 4. Anyone can then run it. No signature, no privileged sender.
const tx = buildActivateTx({ deployment, owner: recipe.owner, setupData })
await walletClient.sendTransaction(tx)
```

## Recipes

| | |
|---|---|
| `compileRecipe(json, deployment?)` | The one you'll use. Recipe file → `{ address, setupData, recipe, deployment }`. Validates as it goes and throws on anything ambiguous. |
| `swapOnArrival(params)` | Template: sell whatever lands here, once, at a limit price. Reusable — later arrivals get sold too. |
| `twapOnArrival(params)` | Template: split whatever lands here into parts and sell over time. One-shot. |
| `stopLossOnArrival(params)` | Template: sell whatever lands here once a feed pair crosses a strike. One-shot, and self-driving — the watch tower polls the condition. |
| `paymentRequest(params)` | Template: "pay me `buyAmount` of `buyToken`, in any token". Reusable. The recipe names no sell token; activate it with `buildActivatePaymentTx`. Takes the time guards only. |
| `bridgeOnArrival(params)` | Template: send whatever lands here to another chain, through Across or CCTP. Reusable, so a refunded deposit is bridged again. |
| `swapIntoDrop(params)` | Template: a swap whose orders pay another drop and activate it from their post-hook. `sellToken` may equal `buyToken` with `activation: 'hook'`, so the order only moves the tokens and pays the solver for the hooks. Returns `{ recipe, appDataDocuments }`. |
| `activateOnArrival(params)` | Template: pass whatever lands here to another drop and have the solver activate it, so that drop runs with no transaction. A same-token `swapIntoDrop` whose limit price leaves `maxFeeBps` for the solver. Returns `{ recipe, appDataDocuments }`. |
| `convertIntoDrop(params)` | Template: `swapIntoDrop` for a convert. Its orders pay another drop and activate it from their post-hook, so a gasless convert in front of a bridge drop needs no transaction. Returns `{ recipe, appDataDocuments }`. |
| `swapThenBridge(params)` | Two templates through `swapIntoDrop`: a swap drop paying a bridge drop, or only the bridge drop when the sell token is already the bridged one. Returns `{ swap?, bridge, appDataDocuments }`. |
| `steps.*` | Build individual steps by hand: `presignSellAll`, `sellBalanceViaHook`, `paymentViaHook`, `convertViaHook`, `presignSellAllAtOracle`, `twapFromBalance`, `stopLossFromBalance`, `payment`, `requireCallResult`, `requireMinBalance`, `requireTimeWindow`, `claimCooldown`, `bridgeAcross`, `bridgeCctp`, `wrapNative`, `approveMax`, `approveBalance`, `sweep`, and `raw` for anything else. |
| `describeRecipe(setupData, deployment)` | The inverse: committed bytes → named steps, decoded arguments, and warnings. See below. |

`swapOnArrival({ activation: 'hook' })` swaps the pre-sign step for `sellBalanceViaHook`: the order is
posted before the drop exists and activates it from its own pre-hook, so nobody sends an activation
transaction. With no guard the hook is needed once, to deploy the drop, and later orders can be posted
with no hook at all (`hookNeeded` says which). With a guard the step is made `strict`: the recipe ends
by telling the handler it ran, and the handler only accepts an order whose own hook did that, so the
guard holds on every order. Writing the step by hand, set `strict` yourself whenever the recipe has a
guard, `once` or a cooldown; `compileRecipe` refuses the combination otherwise.

`paymentRequest({ activation: 'hook' })` does the same for a payment: the recipe still names no sell
token, and the order built by `buildHookPaymentOrder` names it.

`convertOnArrival({ activation: 'hook' })` does it for a convert, whose recipe commits to no price
either. `buildHookConvertOrder` takes the minimum and a `signPrice` callback: the pricer (or the
owner) signs `convertPriceTypedData` over the order, and `ConvertHandler` refuses an order without that
signature. With a zero pricer no signature is needed, and nothing guards the minimum. The template sets
the step's `native`, so the hook wraps a native arrival first (`HookWrapSteps`) and the order sells the
wrapper at the wrapped and native balances together. A step without it keeps its address and takes
tokens only.

`swapIntoDrop` sets the swap's `receiver` to the other drop and gives every order a post-hook that
activates it, so the solver runs both. The receiver must be reusable and must need nothing decided at
activation, so not a convert drop; `hookActivationBlocker` says why one cannot be paid. Register both
drops with the keeper, the swap with `appDataDocuments`: it activates the receiver itself if a solver
skips the hook. `swapThenBridge` is this with a bridge drop as the receiver. `bridgeCctp`
burns on this chain; give it `maxForwardFee` to pay Circle to mint on the other, or relay the mint
yourself. A fast transfer also needs `maxFeeBps`; Circle receives the two as one cap. See [docs/BRIDGING.md](../../docs/BRIDGING.md#bridging-out-of-a-drop).

All three templates take the same optional guards (`minAmount`, `notBefore`, `notAfter`), and
`swapOnArrival` takes an optional `oracle` which turns its `limitPrice` into a floor the feed may only
tighten. All default `receiver` to the `owner`; pass the zero address to leave proceeds in the drop.

Each `steps.*` builder takes only the deployment field naming the contract that hosts it —
`Pick<DropDeployment, 'guardSteps'>` for a guard, and so on. A step's target is part of the drop address,
so asking a guard for `deployment.twapSteps` would misstate what moves that guard's address.

## Addresses and encoding

| | |
|---|---|
| `deriveDropAddress({ deployment, owner, setupData })` | The CREATE2 derivation, off-chain. This is why the UI can quote an address as you type. |
| `encodeRecipe(recipe)` / `decodeRecipe(setupData)` | The abi encoding the address actually commits to. Structural only — for meaning, use `describeRecipe`. |
| `getDeployment(chainId, generation?)` | The addresses that define what a drop address is. `generation` defaults to `LATEST_GENERATION`; `GENERATIONS` holds them all. Throws for an unsupported chain, and distinctly for an unknown generation. |
| `readShedSlots(client, address)` | The code and three storage slots of a cow-shed, read together with a viem `PublicClient`. |
| `shedProblems(expectedDropShed(deployment), slots)` | What no longer matches the address on a deployed drop: implementation, `initialized`, trusted executor, pre-sign storage. Empty means safe to fund. An undeployed address is always empty. |

A derived address is safe to fund only while undeployed or while `shedProblems` is empty: one signed hook
with a delegatecall can rewrite any of those slots, leaving a backdoor for whatever arrives next. A failed
read means unknown, never safe.

## Transactions and orders

| | |
|---|---|
| `buildActivateTx({ deployment, owner, setupData })` | `{ to, data, value }` for deploying the drop and running its recipe. Idempotent — safe to send twice. |
| `buildActivatePaymentTx({ deployment, owner, setupData, sellToken })` | The same for a payment recipe, naming which of the drop's balances pays. Goes through `PaymentSteps.activatePayment`; plain activation of a payment recipe reverts with `NoPaymentToken`. |
| `buildHookOrder({ deployment, owner, setupData, balance, now })` | For a `sellBalanceViaHook` recipe: the ERC-1271 order to post for a funded drop, deployed or not. Returns `{ payload, appDataDocument, orderUid, signature, order, drop }`; upload the document, then post the payload. |
| `buildHookConvertOrder({ deployment, owner, setupData, sellToken, balance, minBuyAmount, now, signPrice })` | For a `convertViaHook` recipe: the order selling the drop's whole balance of `sellToken` for at least `minBuyAmount`, carrying the pricer's signature over it. Async, since it signs. |
| `buildHookPaymentOrder({ deployment, owner, setupData, sellToken, balance, now })` | For a `paymentViaHook` recipe: the order selling the drop's whole balance of `sellToken` for at least the committed `buyAmount`. Its hook names the token, so the drop approves it. Throws for a payment already in `buyToken`, which needs no order. |
| `hookNeeded({ strict, allowance, balance })` | Whether the next order must carry the activation hook: always when strict, otherwise until the drop's allowance to `COW_VAULT_RELAYER` covers the balance. Pass the answer as `hook` to either builder. |
| `hookAppDataTemplate({ deployment, gasLimit?, postHooks? })` | The default appData template: a document holding the activation hook, and any post-hooks. Pass your own `appDataTemplate` to the step to add a partner fee. |
| `postHookAppDataDocument(postHooks)` | The appData of an order with post-hooks and no pre-hook. Commit its hash as the step's `appData` and give the document to the keeper. |
| `dropActivationHook({ receiver, paidIn, gasLimit? })` | The post-hook activating `receiver`, through `activatePayment` with `paidIn` for a payment drop. Activation is permissionless, so it needs no signature. |
| `hookActivationBlocker(receiver)` | Why a post-hook cannot activate `receiver` (it runs once, or it is a convert drop), or `null`. |
| `findSellBalanceOrders(deployment, setupData)` | The whole-balance sells a recipe registers, read from its committed bytes. |
| `parseOrderPlacement(log, { chainId, settlement })` | Decode an `OrderPlacement` event into the order that was placed, with the owner taken from the field its scheme puts it in and the uid recomputed. |
| `toOrderBookPayload(order)` | That order as a `POST /api/v1/orders` body, forwarding the scheme and signature the event carried. |
| `parseExtraData(extraData)` | The `int64 quoteId ++ uint32 validTo` the `data` field carries, or `undefined` if it is some other length. |
| `ORDER_PLACEMENT_TOPIC` | The `topic0` to filter `getLogs` by. The only filter an indexer needs. |
| `ORDER_INVALIDATION_TOPIC` | The companion event's `topic0`. |

`OrderPlacement` is **CoW's own event**, not cow-drop's. Decoding is against `ONCHAIN_ORDERS_ABI` rather
than any particular emitter's ABI — EthFlow's own logs decode here — and an indexer filters on
`ORDER_PLACEMENT_TOPIC` alone. See
[`packages/watch-tower/ARCHITECTURE.md`](../watch-tower/ARCHITECTURE.md).

## Order hashing

The announcement carries no order uid: the owner is in `sender` (pre-signed) or `signature.data`
(ERC-1271), and the digest is the consumer's to compute.

| | |
|---|---|
| `cowDomainSeparator(chainId, settlement)` | `GPv2Settlement.domainSeparator()`, derived rather than fetched. |
| `hashCowOrder(order, domainSeparator)` | The EIP-712 digest. Mirrors `LibCowOrder.hash`. |
| `orderUidFor(order, owner, domainSeparator)` | `orderDigest ++ owner ++ validTo`, the 56 bytes the settlement contract keys signatures by. |
| `packOrderUid(digest, owner, validTo)` | The packing on its own. |
| `ownerOfOrderUid(uid)` | The owner in the middle 20 bytes of an order uid. |
| `COW_ORDER_TYPE_HASH` | `GPv2Order.TYPE_HASH`, built from the type string. |

This is a second implementation of a formula whose ground truth is Solidity, and the drift is silent — a
wrong digest means checking the pre-signature of an order that never existed. Every function here is
asserted against fixtures generated by the compiled contract.

## Rescue

For when a drop's recipe can never succeed — funds arrived late, or a condition stopped holding.

| | |
|---|---|
| `buildRescueForState(…)` | The one to use. Picks the right path from whether the drop is deployed, and returns `{ tx, path }`. |
| `buildRescueTx(…)` | Drop not deployed: `initializeProxyWithoutSetup` — deploy at the same address, skip the recipe, sweep atomically. |
| `buildOwnerSweepTx(…)` | Drop deployed: `trustedExecuteHooks`, since the owner is the shed's admin. |
| `buildDeployOnlyTx(…)` | Deploy the shed, skip the recipe, do nothing else — then operate it as a normal cow-shed. |
| `buildSweepCalls(…)` | The `Call[]` those take: one `sweep` per token, zero address for native. |
| `buildRevokeCalls(…)` | Retire what the drop already placed: `ComposableCoW.remove` per conditional order, `setPreSignature(uid, false)` per pre-signed one. Pass as `revoke` to the builders above. |
| `parseConditionalOrdersCreated(logs, composableCow)` | The order hashes a rescue needs, from the activation receipt. They cannot be computed beforehand — the hash covers the amount that arrived. |

> **A sweep alone does not end a drop's trading.** A registered conditional order stays authorised until
> removed and a pre-signature stays valid until it expires, so an address swept mid-TWAP will still trade
> whatever lands there next. Keep the hashes from the activation receipt alongside the recipe file — they
> are the only way to retire the order later.

`buildRescueForState` and `buildOwnerSweepTx` also take `extraCalls`: any `DropCall`s to run as the drop,
after the revocations and before the sweep. With `extraCalls`, `tokens` may be empty.

All owner-only, none needing a signature. Prefer designing the recipe so rescue is unnecessary: a
`requireTimeWindow` with a `notAfter`, or a deadline branch that lets the setup succeed trivially.

When the owner is a Safe, it has to send the transaction itself:

| | |
|---|---|
| `toSafeTxBuilderBatch({ chainId, safe, name, txs })` | A file for Safe's Transaction Builder holding any of the transactions above, with the checksum it checks on import. |
| `safeTxBuilderChecksum(batch)` | That checksum, ported from the Transaction Builder. |

## Prices

| | |
|---|---|
| `limitPriceToFraction(price, sellDecimals, buyDecimals)` | `'0.95'` → an exact integer fraction. |
| `requiredPayment(quote, slippageBps = PAYMENT_SLIPPAGE_BPS)` | What pays a payment drop, from a CoW **buy** quote for its price: `sellAmount + feeAmount`, plus `slippageBps`, rounded up. Ask a payer for the default 50 bps extra; the keeper accepts at `0`. |

Prices are never floats. The result is committed into an address, so a rounding difference between
your code and the SDK would produce a *different address*, not a slightly different price.

## Things that will bite you otherwise

> **The recipe file is the key, not the commitment.** The compiled `setupData` bytes are what the address
> commits to; the file is the only reproducible way back to them. Change any value — the label, the `once`
> flag, one digit of the price — and you get a different address.
>
> **Fund a drop, lose its recipe before activating it, and nobody can recover the money — the owner
> included**, since `initializeProxyWithoutSetup` needs the same bytes as everyone else and `DropTriggered`
> emits only their hash. (After a first activation the bytes are recoverable from the deploying
> transaction's calldata, which helps only in hindsight.)

> **Guards are steps, not settings.** `requireMinBalance` and `requireTimeWindow` are committed into the
> address, so nobody activating your drop can skip them. Put a `minAmount` on any one-shot recipe a bridge
> might fund in tranches; without it, the first tranche sizes the whole schedule. Ordering affects what a
> guard measures, not whether it binds — the recipe is atomic, so a guard anywhere unwinds the whole
> activation.

> **A cooldown is the third setting between `once` and reusable.** `once: true` spends the address on
> one arrival; `once: false` lets a second activation register a second order over the balance the
> first is still working through. `claimCooldown` records a deadline in the drop and refuses to run
> again before it, so the address keeps taking arrivals while only ever holding one live order. Size
> it to the schedule — `twapOnArrival({ reusableAfter: true })` uses `parts * partDuration` — and put
> it *after* the balance guard, or anyone can re-activate on dust the moment the window opens.

**`salt` and `orderSalt` are different things.** The recipe's `salt` is the factory's user salt: it moves
the drop address, so the same parameters can yield more than one drop (or grind a vanity address without
putting junk in `label`). The `twapFromBalance` step's `orderSalt` is the ComposableCoW conditional-order
discriminator and does not affect the address.

## Reading a recipe back

`describeRecipe(setupData, deployment)` turns committed bytes into named steps with decoded arguments.
Activation is permissionless and unsigned, so the *only* safeguard for someone about to send money to a
drop is re-deriving the address from a recipe they understand.

The output to read is `warnings`, per step. A step it cannot name is not an error — `raw` exists on purpose
— but it is reported as a gap rather than rendered as though understood:

| warning | why |
|---|---|
| target is not a step contract | its meaning cannot be shown, so a funder is trusting the bytes |
| delegatecall to a non-step contract | runs foreign code *as the drop*: it can move any balance and rewrite the shed's storage, including the admin the owner's rescue depends on |
| step contract as a plain call | `address(this)` would be the step contract, whose balance is always zero, so the step reverts or quietly does nothing |
| `allowFailure` | the activation can complete having skipped the step |

Targets are resolved against the generation you pass. A step pointing at a *different* generation's
contracts comes back unknown, which is correct — those addresses host different code, and naming the
step from this generation's ABI could describe it wrongly.

## Generations

`DropRecipeJson.generation` says which deployment of the contracts a file was compiled against. Every
address in a `DropDeployment` feeds the drop's CREATE2 preimage, so the same file against a later
generation yields a *different* address.

It defaults to **1**, not `LATEST_GENERATION`: a file written before the field existed was compiled against
generation 1, and defaulting to the latest would silently repoint it. Everything this package exports pins
the field explicitly. See [docs/DEPLOYMENTS.md](../../docs/DEPLOYMENTS.md).

## Generated constants, and tests

`src/generated/` comes from the foundry build via `scripts/generate-constants.mjs` — run `pnpm generate`
after any contract change. It reads every `contracts/deployments/gen*/` directory, so past generations
survive a redeploy.

`derivation.test.ts` checks this package's off-chain address derivation against fixtures generated by the
compiled contract (`contracts/script/Fixtures.s.sol`). Two implementations of one formula drift silently,
and the failure mode is an address that funds get stranded at.
