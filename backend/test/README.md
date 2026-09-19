# Tests

*French version: [README.fr.md](README.fr.md).*

## Why TypeScript/viem rather than Solidity, here

The project has two layers of tests, and they do not answer the same question.

The Solidity tests (`contracts/*.t.sol`, `forge-std`) run inside the EVM and
verify that a function, in isolation, meets its specification for any input:
this is the natural ground of fuzzing and invariants.

The tests in this directory verify something else: that the contract behaves
correctly when called **exactly as the front end calls it**, through the
generated ABI, with real accounts and real transfers. On `addLiquidity`, this
means concretely multi-contract orchestration: three different ERC-20s (WBTC,
cbBTC, LBTC) must each receive an `approve` from the depositor before the
call, and the contract performs three `transferFrom` in the same transaction.
A Solidity test can call `addLiquidity` directly from the test contract (which
is itself the `msg.sender` and the token holder); a TypeScript test reproduces
the real journey of a user: an account that owns the tokens, approves them,
then sends the transaction. This difference is what makes TypeScript/viem the
right tool here, not a matter of taste.

On `removeLiquidity`, the journey is shorter: no `approve` is required, since
the pool transfers TO the user (there is no incoming `transferFrom` to
authorise) and the LP share holder burns their own shares (the LP token is
`Pool` itself, and `_burn` checks only a balance, not an allowance). It is
still multi-contract orchestration through the ABI: three outgoing ERC-20s in
the same transaction, plus the LP token, with real accounts.

On `swap`, the journey is the shortest of the three: a single `approve`, on
the input token only, since `swap` performs only one incoming `transferFrom`.
It is still orchestration through the ABI, with two different ERC-20s moving in
the same call and real accounts on both sides. It is also the function where
the distinction matters most: the front end already knows how to refuse a zero
amount or an empty pool, but a DeFi protocol composing with the pool does not,
and it is the contract that these tests interrogate.

On `pause` and `unpause`, the journey changes in nature: there is no token to
approve and no amount to transfer, only a caller and a right. What the suite
verifies is therefore an access control exercised through the ABI, with two
distinct accounts (the deployment owner and a third party), then the effect of
the paused state on the three entry points, called as the front end calls
them. It is also the only promise of the contract that is phrased as a
sentence and not as a formula, "when paused, nothing enters and everything can
still leave", which justifies a file of its own rather than sections added to
the other three: split across three, this promise becomes invisible.

On the constructor, what is interrogated is no longer a function but the
DEPLOYMENT itself: the transaction that the team will send to production, with
its eight arguments passed through the generated ABI (the seventh, `_mrn`,
added at I.4 just before `_owner`), then read back one by one through the same
public getters the front end calls. A Solidity test cannot really ask this
question: `PoolTestBase.sol` freezes its arguments once and for all, and the
two revert paths of the constructor are behind it as soon as it has compiled.
It is also the only surface of the suite where an error costs not a failed
transaction but an immutable contract deployed wrongly.

On `currentEpoch`, what is interrogated is neither a frozen value nor a
movement of funds but a CLOCK, read by a third party. The front end, and later
the auction bot, will call `currentEpoch()` through `eth_call` via the
generated ABI, without sending a transaction, only to know which mandate is
running. What the TypeScript suite verifies is therefore that this read
returns the right number at every instant of simulated time, with
`networkHelpers.time` placing each boundary to the second. A Solidity test
would ask the same question through `vm.warp` from inside the EVM, which
verifies the formula but not the read journey.

On `feeInForce`, the answer reverses, and this is the most interesting point
of the directory. The question of the EXTERNAL READER arises as for
`currentEpoch`: the front end and the auction bot will read the fee in force
through `eth_call`. But the TypeScript layer cannot, on its own, prove that
the function does anything at all. As the contract stands, `feeInForce()` is
INDISTINGUISHABLE from a `return NOMINAL_FEE_NUM` through the ABI, IN THIS
FILE, which never calls `setFee`: only `setFee` writes `lastSetFeeEpoch`, and
since AUDIT F7 the constructor initialises it to the sentinel
`type(uint32).max`, an epoch that the clock will never reach, so that the
comparison of the ternary is FALSE from deployment onward, epoch `0` included
(before F7 it was `0` and was therefore true at epoch `0`, which made
`setFee` unreachable during the first epoch). The "current mandate" branch of
the ternary is therefore never taken with a value that distinguishes it from
the other branch. Since `setFee` was handed to the manager of the current
mandate, a legitimate ABI route exists (`setManager`, then `setFee` within the
priority window); it belongs to the `setFee` suite, not to this one.

`test/Pool.feeInForce.test.ts` therefore covers what it can honestly cover:
the function is exposed and readable without a transaction, it follows the
nominal of the POOL QUERIED (two pools with different nominals), the passing
of an epoch requires no call, and the read moves nothing, even when paused.
It states in black and white in its header that the proof is not there. It is
in `test/Pool.feeInForce.t.sol`, which forges the shared slot through
`vm.store` to exhibit the only state where the two branches return different
values. The usual rule of this directory ("TypeScript for the journey,
Solidity for the formula") still holds; what is new here is that a green
TypeScript file is worth nothing without its Solidity twin, and that it is
better to write this in the file than to leave the reader to guess.

On `setFee`, the answer becomes plain again, and the two layers share the work
cleanly. The function has no token to approve and no amount to transfer: it
has a CALLER, an INSTANT and an ARGUMENT, and its four guards
(`Pool.sol:153-170`) bear on exactly these three things. The auction bot will
send this transaction from a real account, a few seconds after the epoch
rollover, and the front end will read `feeInForce()` back through `eth_call`
right after: this is the journey that `test/Pool.setFee.test.ts` interrogates,
with its four distinct roles (the deployment owner, the manager of the
mandate, the manager of ANOTHER mandate, any third party) and its clock placed
to the second by `setNextBlockTimestamp`. The priority window is twelve
seconds: a relative `time.increase` would drift there by the second consumed
by the preceding `setManager`, and this is the number one trap of this suite.

What the TypeScript layer cannot do on `setFee` is sweep a domain: each draw
would cost a transaction and an RPC round trip. `test/Pool.setFee.t.sol` does
it, on the five axes of the function, and it carries in particular the only
honest formulation of the window: an EQUIVALENCE, where the same draw decides
the expected branch. Two one-sided tests would be satisfied by a window placed
elsewhere.

`setFee` is also the function that brought the `feeInForce` suite to life: it
is the only organ that writes `lastSetFeeEpoch`, hence the only one through
which a legitimate ABI route leads to the "current mandate" branch of the
ternary. The `setFee` suite uses it as an OBSERVABLE (`feeInForce()` is the
only read that says what the protocol charges) without re-testing it: it has
its own file, and its own proof through `vm.store`.

On reentrancy in add-liquidity (AUDIT F4), the answer is plainly TypeScript,
and for the very reason that already houses `addLiquidity` here. The flaw is
formulated neither in time nor in internal state, but in MULTI-CONTRACT
ORCHESTRATION: `addLiquidity` mints the shares and writes the three reserves
before the loop of the three `safeTransferFrom`, so that between the two the
pool has credited three reserves and has collected at most one token. To
exhibit it, one needs a basket of three distinct ERC-20s of which ONLY ONE is
booby-trapped (`contracts/MockReentrantBTC.sol`, deployed for the occasion),
an account that approves the three then sends the transaction, and a
re-entry that crosses the token -> pool boundary inside a `transferFrom`. A
Solidity test cannot ask this question: the test contract would be at once the
caller, the share holder and the trigger, and the re-entry would have no
boundary left to cross. `test/Pool.reentrancy.test.ts` therefore deploys the
real mock, entrusts it with real LP shares so that the exit it attempts is an
exit THAT WOULD HAVE SUCCEEDED, and watches the hook fire from the ABI. The
file first verifies that the hook actually fires on a harmless call, without
which the next two `it` would be green for the wrong reason, then pins the
revert by its custom error selector (`ReentrancyGuardReentrantCall`, exposed
by the ABI of the Pool, which inherits OpenZeppelin's `ReentrancyGuard`),
never by a string match. The last `it` holds the counterpart: outside a
re-entry, an ordinary exit remains possible, the guard closes a path and not a
function.

The Solidity layer (fuzz, invariants, state forging through `vm.store`,
tenability of the bands under a depeg, non-regression of the seven other audit
flaws) is a distinct question, treated in its own section further down.

## Scope covered

This suite covers `Pool.sol` alone. The OpenZeppelin dependencies (`ERC20`,
`Ownable`, `Pausable`, `SafeERC20`, `Math`) are out of scope: their behaviour
is assumed correct, and only what `Pool.sol` does with them is tested (the
amounts it transfers, the amounts it mints, the errors it triggers). The only
assumed exception is `SafeERC20`, whose promise itself is verified on the four
call sites that carry the basket tokens: see the section devoted to it further
down, and the reason that puts it there.

The basket is frozen at three BTC wrappers with EQUAL targets, one third each:
WBTC at index 0, cbBTC at index 1, LBTC at index 2. There is no longer a
fourth token nor differentiated target weights.

The suite today counts 492 green tests: 303 in TypeScript and 189 in
Solidity, the security audit having added `test/Pool.reentrancy.test.ts` to
the first layer and `test/Auction.security.t.sol` plus
`test/Pool.security.t.sol` to the second. Four attack scripts
(`scripts/attack/attack_auction_brick.ts`, `attack_auction_snipe.ts`,
`attack_rent_burn.ts`, `attack_owner_squat.ts`, 14 assertions in total)
replay the same flaws against a local node, on contracts deployed by Ignition
and not by a test fixture; they count in neither of the two totals above, and
this is intended: they interrogate a DEPLOYMENT, not a specification. To these
are added 3 tests marked "skipped" (the FEE_DEN migration documented in IV of
`Pool.feeSplit.t.sol`: the `FEE_DEN` constant cannot be modified without
touching `Pool.sol`, out of scope for this task; the BID_SILENCE test of
`Auction.test.ts`: `bidSilence` is not an on-chain guard, AUDIT F3 made this
explicit, it is a sequencing instruction for the bot, the A4 gate remaining on
the roadmap. The fixture deploys `BID_SILENCE = 60`, like the Ignition
module).

Step I.4 adds two files, `test/Pool.rent.test.ts` (25 tests) and
`test/Pool.rent.t.sol` (7 tests). The expected values are derived from the
formula of I.4 (build-auction.md 4.4), not from an observed output. The last
two tests of `Pool.rent.t.sol` (`test_ClaimableMatchesClaimRentTransfer`,
`test_ClaimRentRevertsWhenClaimableIsZero`) pin the `claimable` view: it
returns to the wei what `claimRent` transfers, and a zero view authorises no
draw (revert `ZeroRentOwed`). This is the foundation of the differential
invariant I.6.

Step I.6 adds the deferred Foundry invariants: the handler of
`test/Pool.invariant.t.sol` is extended to the manager path
(`managerCut > 0`) for I3 (each leg within its band, any caller), and a new
file `test/Auction.invariant.t.sol` carries I4: the MRN held by the Auction
covers at all times `Σ refunds + pendingAmount + highBid`. Both invariants are
paired with a mutation test (guard removed from the contract -> the invariant,
and it alone, fails) and with deterministic tests that prove each sensitive
path reachable.

## Structure of the suite

`Pool.constructor.test.ts`:

```
Pool.constructor
  I] Values frozen at construction
    A) Immutables read back through their getter
    B) Values taken from the deployment block
    C) Initial mutable state
    D) The token basket
  II] The two fee band guards
    A) FeeTooHigh, the bound of _nominalFeeNum
    B) EmptyFeeBand, the bound of _minFeeNum
    C) Each guard raises ITS error
  III] The two auction clock guards
    A) ZeroEpochDuration, the bound of _epochDuration
    B) PriorityWindowTooLong, the bound of _priorityWindow
    C) Each guard raises ITS error, several faulty arguments at once
  IV] Edge cases
    A) Zero fees, deliberately accepted
    B) treasury and owner are two distinct roles
```

`Pool.currentEpoch.test.ts`:

```
Pool.currentEpoch
  I] The starting epoch
    A) At deployment
  II] The boundary of the first rollover
    A) The last second of epoch 0 and the first of epoch 1
    B) The following boundaries are spaced exactly EPOCH_DURATION apart
    C) An arbitrary epoch, far from the first rollover
  III] Properties of the clock
    A) The read is monotonic
    B) The clock does not stop when the pool is paused
    C) The read has no side effect
```

`Pool.feeInForce.test.ts`:

```
Pool.feeInForce
  I] The value returned at deployment
    A) The nominal passed to the constructor, on two distinct pools
    B) Agreement with the raw getter feeNum()
    C) lastSetFeeEpoch is readable through the ABI
  II] The fallback to the nominal when the epoch has rolled over
    A) Epoch 1
    B) A far epoch
  III] Properties of the read
    A) The read has no side effect
    B) The pause does not change the returned value
```

`Pool.addLiquidity.test.ts`:

```
Pool.addLiquidity
  I] addLiquidity on an empty pool
    A) Nominal case
    B) Reverts
    C) Edge cases
  II] addLiquidity on a seeded pool
    A) Nominal case
    B) Reverts
    C) Edge cases
    D) Imbalanced pool
      1) Composition and shares, independently of the internal formula
      2) Observable consequence of the anchor choice (hand calculation)
      3) Event with distinct amounts
      4) Rounding (ceilDiv, G2): the unanchored leg always grows by at
         least the truncated value, never less
```

`Pool.removeLiquidity.test.ts`:

```
Pool.removeLiquidity
  I] removeLiquidity on a blank pool
    A) Reverts
  II] removeLiquidity on a seeded pool
    A) Nominal case
    B) Reverts
    C) Edge cases
      1) _burnedShares == 0
      2) Integer rounding, always in favor of the pool
      3) Full withdrawal and share ownership
      4) Successive withdrawals
    D) Imbalanced pool
      1) Composition and proportionality
      2) Quantified consequence of the imbalance (hand calculation)
      3) Event with distinct amounts
  III] Conservation properties
    A) Round trip addLiquidity then removeLiquidity
    B) Fees go back to the LPs
```

`Pool.swap.test.ts`:

```
Pool.swap
  I] Structural guards
    A) Blank pool (no addLiquidity, all three reserves at zero)
    B) InsufficientReserve (no `it`: guard unreachable through the ABI,
       documented in a comment and deferred to the Solidity layer)
  II] swap on a seeded pool, feeNum = 5
    A) Nominal case
    B) Sweep of the six distinct (indexIn, indexOut) pairs
    C) Reverts
    D) Edge cases
    E) Imbalanced pool
    F) Per-asset bands (floor/ceiling)
  III] Conservation properties
    A) No value created ex nihilo
    B) LP accounting intact
```

`Pool.pause.test.ts`:

```
Pool.pause
  I] pause and unpause
    A) Access control
    B) Wiring to the OZ state
  II] Effect on the entry points, pool paused
    A) addLiquidity refuses
    B) swap refuses
    C) removeLiquidity accepts
    D) setFee stays callable
  III] Return to the normal state after unpause
```

`Pool.manager.test.ts`:

```
Pool.manager
  I] Reading the current mandate
    A) Epoch 0, personne nomme
    B) Epoch 0, managerOf[0] and manager() coincide
    C) Epoch 1, managerOf[1] empty: manager() returns 0x0
    D) Epoch 7, managerOf[7] sette
  II] setAuction
    A) onlyOwner
    B) First set to a non-zero address
    C) Second set, whatever the address
    D) First set to address(0): silent no-op, bootstrap path
  III] setManager - appelant
    A) non-zero auction, msg.sender == auction: success
    B) non-zero auction, msg.sender other: reverts NotAuctionOrOwner
    C) zero auction, msg.sender == owner: success (bootstrap path)
    D) zero auction, msg.sender other: reverts NotAuctionOrOwner
    E) auction == msg.sender == owner : succes (cas degenere)
  IV] setManager - gardes de fond
    A) _who == address(0): reverts ZeroManager
    B) _epoch <= currentEpoch(): reverts EpochAlreadyStarted
    C) _epoch == currentEpoch() + 1 : succes
    D) Double nomination, same epoch or distinct epochs
  V] ManagerSet event
    A) setManager success
    B) setManager revert
```

`Pool.setFee.test.ts`:

```
Pool.setFee
  I] The nominal path
    A) The fee set by the current mandate's manager
    B) The FeeSet event
  II] The four guards
    A) NotManager - the caller is not the current mandate's manager
    B) OutsidePriorityWindow - the window is closed
    C) FeeAlreadySetThisEpoch - one write per mandate only
    D) FeeOutOfBand - the manager's band is
       [MIN_FEE_NUM, MAX_FEE_NUM / UNBALANCE_FACTOR]
  III] Guard order
    A) Access comes before the window
    B) The window comes before uniqueness
    C) Uniqueness comes before the band
  IV] Mandate 0
    A) Nomination is impossible there
    B) The fee is therefore closed to everyone there
  V] The next mandate falls back to the nominal
    A) Without re-election
    B) With re-election
  VI] The pause does not block setFee
```

`Pool.reentrancy.test.ts` (AUDIT F4):

```
Pool: F4 reentrancy in add-liquidity
  I] The hook of the booby-trapped token really fires
    A) An armed hook on a harmless call fires, addLiquidity still passes
    B) The booby-trapped token holds the LP shares that would make its exit legitimate
  II] The re-entry on removeLiquidity from addLiquidity
    A) The re-entry reverts with ReentrancyGuardReentrantCall
    B) The whole deposit is rolled back, the booby-trapped token keeps no share
    C) An ordinary exit, outside re-entry, remains possible
```

Section `I` is not a decorative preamble. Without it, the three `it` of `II`
would also pass if the hook never fired, and the suite would prove the inertia
of the mock instead of the guard of the pool.

`Auction.test.ts` (I.3, step 8b of the plan):

```
Auction
  I] placeBid: the window and the threshold
    A) First bid below MIN_OPENING_BID reverts BidTooLow (test 18)
    B) Raise below +10% reverts, exactly +10% passes (test 19)
    C) Bid outside the window reverts WindowClosed (test 20)
    D) Bid during BID_SILENCE (test 21, skipped: bidSilence is not an on-chain guard)
  II] refunds: credit and withdrawal
    A) The outbid bidder is credited, not transferred (test 22)
    B) A contract that reverts on receipt can be outbid (test 23)
    C) The highest bidder is manager-designate (test 24)
  III] settle: burns, transfers, calls notifyRent, emits the event
    A) settle burns 30%, sends 70% to the pool, second settle is a no-op (test 25)
    B) settle by a random address passes (test 26)
    C) Mandate without a bidder: settle reverts and pool stays tradable (test 27)
  IV] withdrawRefund: CEI and pull-only
    A) A former bidder withdraws their refund
    B) A call without an available refund reverts NoBidToRefund
    C) Another bidder cannot withdraw the first one's refund
  V] Reset by comparison (build-auction.md 4.5)
  VI] windowOpen and closesAt: views
```

`contracts/Auction.t.sol` (Solidity layer of I.3):

```
AuctionEpochResetTest            reset by comparison, refunds preserved
AuctionManagerCouplingTest       Auction/Pool coupling, mandate already filled
AuctionSettleInvariantTest       70/30 split, idempotence, Settled event
AuctionWithdrawRefundCEITest     CEI of withdrawRefund
```

Three points of I.3, documented where one should look for them.

1. `HIGH_BID_BPS` is set to `11000` in `Auction.sol`, not `1100` as written in
   the I.3 brief. `1100 / 10000 = 0.11 = 11%` of highBid, which is NOT a +10%
   raise, it is a collapse. The announced rule ("+10% raise") requires
   `1.10 * highBid`, that is `11000 / 10000` or `1100 / 1000`. The brief's
   combination of `1100` + `10000` is a typo; the corrected value `11000`
   gives the rule that test 19 pins, and the constant is documented in a
   comment above its declaration.

2. `setManager` is called ONLY ONCE per auction, at the time of `settle()`,
   with the `highBidder` of the moment, that is to say the LAST bidder of the
   auction at the moment it rolls over. The `managerOf[epoch] != address(0)`
   guard of Pool.setManager (I.1) holds: a second call would revert
   `ManagerAlreadySet`, and the Auction never attempts it. AUDIT F1: it can no
   longer even attempt it by accident: `_settle` itself tests
   `pool.managerOf(pendingEpoch)` and refunds the captured winner instead of
   calling `setManager`, which makes `ManagerAlreadySet` unreachable from the
   auction path. `placeBid` does not touch `pool.setManager`: for the whole
   duration of the auction, `pool.managerOf(epoch) == address(0)`, and the
   front end reads `auction.highBidder()` to display the current leader. The
   earlier design named the FIRST bidder (a hostile actor could place the
   minimum bid and become manager before a better bidder outbid them); the
   corrected design upholds rule R3 (the office is taken by the passage of
   time) and fixes the appointment on the LAST bidder, who is necessarily the
   best. The header comment of `Auction.sol` (point 3) holds the full
   justification; test 24 verifies this timing in two steps:
   `managerOf(epoch) == address(0)` after a `placeBid`, and
   `managerOf(epoch) == B` after `placeBid(A)` + `placeBid(B)` + `settle()`.

3. The `notifyRent(uint256)` stub added to `Pool.sol` at I.3 is intentionally
   empty: it accepts any caller and does nothing, so as not to break the
   Auction's `settle()` (which calls `pool.notifyRent(lpAmount)`). I.4 will
   replace this body with the linearly streamed accumulator of LP rent
   (build-auction.md 5.4). The stub is documented in a comment and the FIXME
   is preserved for grep.

The Solidity layer, for its part, is read by file rather than by tree:

```
test/Pool.addLiquidity.t.sol     fuzz of both branches (empty pool, seeded pool)
test/Pool.removeLiquidity.t.sol  fuzz of the blank pool and the seeded pool
test/Pool.swap.t.sol             fuzz, domain shared through MAX_IN_BAND_AMOUNT
test/Pool.safeERC20.t.sol        the four SafeERC20 sites carrying the basket
test/Pool.forgedState.t.sol      properties reached by forged state (vm.store)
test/Pool.feeInForce.t.sol       slot packing + lazy read, through vm.store
test/Pool.setFee.t.sol           fuzz of setFee's five axes (band, caller, instant, epoch)
test/Pool.depeg.t.sol            the bands against a real depeg of one wrapper
test/Pool.invariant.t.sol        handler (including the manager path) + seven invariants + afterInvariant vacuity guard + two targeted tests
test/Pool.feeSplit.t.sol         crossed bounds + invariant I1 of fee conservation (I.2)
test/Pool.rent.t.sol             accumulator formula + _update ordering on mint/burn/transfer (I.4)
test/Pool.security.t.sol         audit non-regression F5/F6/F7/F8 (vm.warp, vm.store, pool outside the basket)
test/Auction.security.t.sol      audit non-regression F1/F2/F3 (vm.warp to the second, over two epochs)
test/Auction.invariant.t.sol     handler placeBid/settle/withdrawRefund/warp + invariant I4 (equality: the Auction's MRN == refunds + pending + highBid + deadMrn) + six targeted tests
contracts/Pool.gas.t.sol         gas measurements (report in GAS.md)
contracts/Pool.t.sol             decimals()
contracts/MockWrappedBTC.t.sol   the basket's ERC20Capped mock
contracts/MRN.t.sol              the native MRN token (migrated to ERC20Burnable at I.3)
contracts/Auction.t.sol          Auction, Solidity layer I.3
```

The seeding is hard-coded, and at EQUAL amounts. On an empty pool,
`addLiquidity` ignores `_anchorIndex` entirely and sets
`amounts[0] = amounts[1] = amounts[2] = _amount` (`Pool.sol:93`). A first
deposit of `_amount` therefore gives reserves `[_amount, _amount, _amount]`,
`mintedShares = 3 * _amount - MINIMUM_LIQUIDITY` (`Pool.sol:91`) and
`totalSupply = 3 * _amount`, the missing `MINIMUM_LIQUIDITY` being minted to
the dead address (`Pool.sol:98`). There is no longer a `targetOf` nor
differentiated target weights: the three targets are equal, one third each.
The whole `I]` suite (empty pool) is written on this basis, and the seeded
fixtures of the four TypeScript files follow from it: `SEED_AMOUNT = 100e8`
gives reserves `[1e10, 1e10, 1e10]`, `29,999,999,000` shares to the depositor
and a `totalSupply` of `30,000,000,000`.

Section `II.D` deserves a word. It does not recompute the internal formula of
the contract on a seeded pool (`Math.ceilDiv(_amount * reserves[i],
reserves[_anchorIndex])`, `Pool.sol:108`) in JavaScript to compare it with the
on-chain result: a test that reimplements the line it tests proves nothing, it
verifies that the code does what the code does. Sub-section `1)` verifies
instead properties that are deduced from what an AMM must be, independently of
the implementation: a deposit does not change the composition of the pool (the
ratio between two reserves is identical before and after, verified by
directly comparing the expected reserves (each reserve must grow by the same
fraction as the deposit represents on its anchor) with those read on-chain),
and the shares issued are proportional to the fraction of the pool
contributed. This composition property is tested once per anchor (three
distinct `it`, a named helper function factorises the scenario): each anchor
is a different transaction, hence a behaviour to verify separately, one
assertion per test. Sub-section `2)` documents, with hard-coded amounts and a
hand calculation in a comment, the observable consequence of the choice of
anchor: for an identical nominal amount, anchoring on the scarcest asset mints
more shares and takes more of the other tokens than anchoring on the most
abundant asset.

The imbalance no longer comes from unequal target weights (there are none
left) but from the fixture's preliminary swap alone.
`deployImbalancedPoolFixture` seeds at `1000e8` per leg (hence
`[1000e8, 1000e8, 1000e8]`), then swaps `250e8` of token0 for token2 at
`feeNum = 0`, which returns `200e8`: the reserves become
`[1250e8, 1000e8, 800e8]`. It is therefore token0 (WBTC), which RECEIVED the
swap, that is the most abundant, and token2 (LBTC), which left it, the
scarcest; token1 (cbBTC) stays in the middle, untouched. Nothing in this
depends on the identity of the tokens, everything depends on the direction of
the swap. The fixture stays within the bands (`sum = 3050e8`, that is `40.98%`
/ `32.79%` / `26.23%`, all between 13 and 53).

Sub-section `3)` verifies that the `AddedLiquidity` event carries three
distinct `amountsIn` on this unbalanced pool (`[10,000,000,000, 8,000,000,000,
6,400,000,000]` for a deposit of `100e8` anchored on token0), which the
verification on an empty pool (`I.A`) cannot structurally show, the equal-amount
seeding giving three identical legs there. Sub-section `4)`, added with the
switch from integer division to `Math.ceilDiv` (`Pool.sol:108`), pins the
rounding: a deposit of `333` anchored on token1 grows the reserves by
`[417, 333, 267]`, where truncation would have given `[416, 333, 266]`. The
test ALSO reads what the depositor actually paid, and finds that it is the
same triplet: the rounding goes to the pool, never to the caller, exactly like
the truncation of `removeLiquidity` and that of `amountOut` in `swap`.

One test is an exception to the rule "one assertion per `it`" in the strict
sense of the transaction count: "on a freshly seeded pool, `mintedShares` is
identical whatever the anchor" (`II.A`) executes three deposits, one per
anchor, and concludes with a single assertion on their equality. The property
follows directly from the equal-amount seeding: the three reserves are worth
`1e10` just after the first deposit, so `supply * _amount /
reserves[_anchorIndex]` (`Pool.sol:103`) no longer depends on the anchor at
all. It is an equality of THREE terms, and an equality cannot be broken down
into independent tests without losing what it asserts: an `it` isolated per
anchor would prove one value, never the equality of three values. This is
different from the composition case above, where each anchor is a distinct
transaction and behaviour.

Section `II.C` of `Pool.removeLiquidity.test.ts` deserves the same kind of
word as `II.D` of `addLiquidity`. Its sub-section `2)` (integer rounding) fixes
a case where Solidity's integer division truncates the amount to be paid out:
burning a single share on a pool seeded at 100 (8 decimals) on each reserve
returns zero tokens, the lost fraction remaining acquired by the other share
holders. This is an assumed design rule (the pool never loses to the benefit
of a single withdrawal), and the test verifies it with a hard-coded value and
the calculation in a comment, rather than by recomputing the internal formula,
since the recomputation would prove only the consistency of the code with
itself. Its sub-section `3)` goes further: a withdrawal of the whole "free"
balance of a depositor (everything except the shares lost to the dead address)
leaves a non-zero residue in each reserve, `334` units on each of the three,
the seeding being at equal amounts (hand calculation in a comment: `1e10 *
29,999,999,000 / 3e10 = 9,999,999,666`, that is `334` left over). It is the
same anti-inflation protection as `MINIMUM_LIQUIDITY` at seeding, but observed
from the other side: the pool structurally cannot empty itself below the
threshold that its first burned share guarantees. Its sub-section `4)`
verifies that the function behaves the same way on the second pass as on the
first: two successive withdrawals of the same quantity of shares return
exactly the same amounts, because it is the ratio `reserves[i] / totalSupply`
that stays invariant under a withdrawal (both fall by the same fraction), not
the reserves in absolute value.

Section `III` changes register: it no longer tests a particular value but
properties that must hold whatever the exact implementation of the formula.
`III.A` verifies that a round trip of deposit then withdrawal never creates
value ex nihilo (one never recovers more than one deposited), on the three
tokens independently through a named helper function, in the same spirit as
`assertCompositionPreservedWhenAnchoredOn` of `addLiquidity`. `III.B` verifies
the economic counterpart of the fee model: a third party who makes a round
trip of swaps leaves part of their amount in fees in the reserves
(`Pool.sol:139`), and the pool's sole LP benefits from it at withdrawal,
recovering strictly more than their initial deposit.

`Pool.swap.test.ts` calls for six remarks.

Section `I` tests the two guards added on 2026-08-15, and one of the two is
not testable. `ZeroOutput` is: on an empty pool, the output reserve is zero,
so `amountOut` is too, and the call is refused instead of collecting the
incoming `transferFrom` while returning nothing. `InsufficientReserve` is not:
it can only fire if the INPUT reserve is zero (as soon as
`reserves[_indexIn] > 0`, `amountOut` is strictly less than
`reserves[_indexOut]` by construction of the formula), and this state is no
longer reachable through the ABI once `ZeroOutput` is in place:
`addLiquidity` fills the three reserves together, `removeLiquidity` always
leaves a residue, and `swap` can no longer empty a reserve. The guard
therefore protects an invariant, not a common path, and it takes on meaning in
Phase 2, where the Newton solver could bring `amountOut` up to
`reserves[_indexOut]` through a different rounding. It is documented in a
comment in the suite and referred to the Solidity layer, the only one able to
forge the state through `vm.store`: this is now done, in
`test_InsufficientReserveReachedViaForgedState` (`test/Pool.invariant.t.sol`).
It is the same kind of branch as the `totalSupply() == 0` of
`removeLiquidity`: real, but unreachable from outside.

Section `II.B` sweeps the six distinct `(indexIn, indexOut)` pairs, one per
`it`. On `deploySeededPoolFixture`, the equal-amount seeding gives
`[1e10, 1e10, 1e10]`: the six pairs therefore return exactly the same amount,
`904,956,798` for an input of `1e9` at `feeNum = 5`, and a single constant
`NOMINAL_SWAP_AMOUNT_OUT`, computed by hand, is enough. Each pair is
nonetheless tested individually, and not through a loop enclosed in one `it`:
each is a different transaction at the ABI level, hence a behaviour to verify
separately, in the spirit of the "one anchor = one `it`" of `addLiquidity`.

Section `II.D` documents an assumed design choice: `_indexIn == _indexOut` is
NOT guarded. The call succeeds, the swapper pays `_amount` and recovers
`amountOut` of the same token, so they lose the fees and the slippage. Two
`it` verify it through on-chain reads, and the conclusion is the one that
justifies the absence of a guard: nothing is drained from the pool, the
reserve rises by exactly what the caller loses. It is the only one of the
three degenerate cases of `swap` not to have received a `require`, and the
reason is there: the other two made an integrator lose money without their
being able to know, this one makes lose money only whoever asks for it
explicitly.

Still in `II.D`, one case has changed in nature: the former "`amountOut` stays
strictly below `reserves[_indexOut]`, even on an input much larger than the
reserves" expected `amountOut < reserveOut`. The property itself still holds
from the constant-product formula alone, but it is no longer reachable through
the ABI: the band loop (`Pool.sol:151-154`) now reverts well before. On
`deploySeededPoolFixture` (`[1e10, 1e10, 1e10]`, `feeNum = 5`), an input of
`2e10` would bring the incoming leg to `69.21%` of the sum, far above the
ceiling of `53%`, hence `CeilingTouched(0)`, and it is indeed index `0` that
interrupts the call, the loop sweeping the indices in order. The test now
verifies this revert, with a comment that explains the change rather than
erasing the trace of the former property.

A single test of the suite needs TWO pools alive at the same time, the
comparison `feeNum = 0` against `feeNum = 5` (`feeNum` is fixed at
construction, and `setFee` is open only to the manager of the current
mandate, within their priority window). Both `loadFixture` are called there
before any write, and this is not cosmetic: `loadFixture` restores a snapshot
of the chain, which destroys everything deployed after it was taken. Loading
the second fixture after minting on the first would erase that mint, and
loading the older of the two second would erase the contracts of the other. A
corollary used elsewhere in the file: two `loadFixture` of the SAME fixture
never give two independent pools, only twice the same one, so the comparison
"the scarcest against the intermediate" (`II.E`) is done by two `simulate`
(which write nothing) on a single pool. The labels hold to the preliminary
swap of `deployImbalancedPoolFixture` and not to the identity of the tokens:
reserves `[1250e8, 1000e8, 800e8]`, so token0 (WBTC) the most abundant, token2
(LBTC) the scarcest, token1 (cbBTC) the intermediate (see the equivalent
remark on `Pool.addLiquidity.test.ts` above). From token0, the two possible
destinations are therefore token1 (the intermediate, `7,407,407,407` returned)
and token2 (the scarcest, `5,925,925,925`), at an identical input of `1e10` and
`feeNum = 0`.

Finally, section `II.F` covers the band loop, placed after the computation of
`amountOut` and its existing guards, before `BadSlippage`
(`Pool.sol:151-154`). The bands are not differentiated per asset despite the
name of the section, inherited from an earlier design: `Pool.sol` carries two
SCALAR constants, `floor = 13` and `ceiling = 53` (`Pool.sol:20-21`), and the
loop applies them to the three indices identically. The condition is
expressed in ratios, never in absolute values, and by strict inequalities:

```solidity
require(afterSwapReserves[i] * 100 < ceiling * sum, CeilingTouched(i));
require(afterSwapReserves[i] * 100 > floor  * sum, FloorTouched(i));
```

It bears on the ARRIVAL state of the swap, never on the starting state nor on
the direction of the exchange. Four cases are tested. The first three on
`deployImbalancedPoolFixture` (`[1250e8, 1000e8, 800e8]`, `feeNum = 0`): a
`0 -> 2` of `800e8` that pushes the INCOMING leg to `57.94%`, above its
ceiling (`CeilingTouched(0)`); a `1 -> 2` of `800e8` that pushes the OUTGOING
leg to `12.71%`, under its floor (`FloorTouched(2)`); and a nominal `0 -> 2`
of `100e8`, which leaves the three legs at `43.68%` / `32.35%` / `23.96%`,
verified on the resulting reserves and not on the mere absence of a revert.

The fourth is the most important of the four, since it alone justifies that
the loop traverse the THREE indices and not only `_indexIn`/`_indexOut`: a
swap that dilutes the UNINVOLVED leg out of its band, while the two active
legs each remain within theirs. It runs on `deployZeroFeeSeededPoolFixture`
(`[100e8, 100e8, 100e8]`, `feeNum = 0`) and requires two preparations, a
`1 -> 0` of `50e8` then a `2 -> 0` of `47e8`, which park token0 at `13.247%`,
just above its floor, without pushing anyone out of their band. The `1 -> 2`
of `35e8` that follows leaves token1 at `52.93%` and token2 at `34.10%`, both
compliant, and yet drops token0 to `12.97%` without a single satoshi of its
reserve moving: it is the denominator, the sum of the three, that took it out
of its band. `FloorTouched(0)`. A single preparation is not enough: the
required dilution would then make token1 cross its own ceiling first.

`Pool.pause.test.ts` calls for three remarks.

The first sets the boundary of the scope, more finely than the "the OZ
dependencies are out of scope" of the opening paragraph. The rule is: we test
what `Pool.sol` DECIDES, never what OpenZeppelin EXECUTES. Pausing a pool
already paused reverts with `EnforcedPause()`, but it is OZ's modifier that
does it, not a line of `Pool.sol`; likewise for the emission of `Paused` and
`Unpaused`. These cases are not tested. On the other hand, "the owner calls
`pause()`, then `paused()` is `true`" is, because it is the only assertion
that proves the external function is actually wired to `_pause()`: without it,
a function with an empty body would pass the whole suite. The same reason
applies to `onlyOwner` on the two levers, which is a choice of `Pool.sol` and
not of OZ, and the same reason for the whole of section `II`, which does not
verify the working of the modifier but the choice of the functions on which it
is placed.

The second bears on the order of the guards, which this suite documents like
the other three, but with a shorter conclusion. A modifier is not a `require`
placed before the function: it is a body into which the compiler inlines the
body of the decorated function, at the location of the `_;`. Everything that
precedes the `_;` therefore executes first, and `whenNotPaused` entirely
preempts the guards of the body, `BadSlippage`, `ZeroOutput`, the ERC-20
errors and even out-of-bounds index panics. A single `it` establishes this
preemption, where the other files devote a test to each pair of guards.

The third bears on `II.C` and on what an assertion must assert. A test that
merely observes the absence of a revert on `removeLiquidity` also passes if the
function does nothing: an assertion is needed on the amounts actually paid out
and on the reserves afterwards. It is the central promise of the pause, it
deserves better than a double negation.

`Pool.manager.test.ts` calls for three remarks.

The first holds to the specificity of the third surface of the contract. The
`managerOf`/`setAuction`/`setManager` panel has no analogue among the five
other TypeScript functions: `manager()` is a pure observer of
`managerOf[currentEpoch()]`, `setAuction` is a single-shot, and `setManager`
is the only function of the contract to take an epoch as argument rather than
an amount. Split between the pause suite and the swap suite, the boundary
between bootstrap and nominal regime would disappear: one would see "owner
can" and "third party cannot" without seeing the moment when the right shifts
from the first to the second. The file is therefore refocused on the
disjunction of `Pool.sol:116`:
`msg.sender == auction || (auction == 0x0 && msg.sender == owner)`, whose two
branches do not have the same lifespan.

The second holds to the fact that the cases impossible through the ABI reveal
something about the code rather than about the test. Section I.B holds, not
"managerOf[0] set, manager() returns it", but the reachable portion of the
statement: that `manager()` and the direct read of `managerOf[0]` through its
public getter return the same value, a strictly weaker condition but one that
suffices to pin down a possible index hijack. The same approach in I.C:
`managerOf[0]` is not settable by `setManager` (the `_epoch > currentEpoch()`
guard of `Pool.sol:117` is strict), so the test holds the verifiable portion
"managerOf[1] empty at epoch 1". The comment says so, so that the reader knows
the statement of the prompt was more ambitious than the test is.

The third holds to the silent no-op of `setAuction(0x0)` (section II.D), which
is a deliberate choice, not an oversight. The guard `Pool.sol:111` checks only
`auction == address(0)`: passing zero as argument satisfies the guard and sets
`auction = 0x0`, identical to the starting state. This is what keeps the
bootstrap path open after every `setAuction(0x0)`, hence what allows the owner
to appoint managers epoch by epoch until the bidder arrives. The test verifies
both faces of the no-op (no revert, `auction()` stays at `0x0`) then the
consequence: a later `setManager` by the owner, on a valid future epoch,
succeeds. The mention "no-op silencieux, voie bootstrap" in the title is what
prevents a later reader from taking the section for a test to delete on the
grounds that the transaction writes nothing.

`Pool.constructor.test.ts` calls for three remarks.

The first bears on the boundary that its two fee guards test, and it is not
the one read at first glance. The two `require` of the constructor
(`Pool.sol:70-71`) do not bound the base of the fee but the EFFECTIVE fee: the
imbalance surcharge multiplies the base by `UNBALANCE_FACTOR`, hence
`base * UNBALANCE_FACTOR <= MAX_FEE_NUM`. With `MAX_FEE_NUM = 50` and
`UNBALANCE_FACTOR = 2`, the bound of the two arguments therefore falls on
`25`, not on `50`: `25 * 2 = 50` passes, `26 * 2 = 52` reverts. It is the same
inequality written twice, on `_nominalFeeNum` then on `_minFeeNum`, and this
is precisely what makes section `II.C` necessary. Nothing in the code
guarantees, on reading alone, that the returned error names the right
argument: a swap of `FeeTooHigh` and `EmptyFeeBand` would compile, would pass
tests that demanded only a revert, and would send the operator to correct the
wrong parameter at deployment. The three cases of `II.C` close this
confusion, including the one where both arguments are faulty: `FeeTooHigh`
comes out first, `_nominalFeeNum` being checked before `_minFeeNum`.

The second bears on the two clock guards added in section `III`
(`Pool.sol:72-73`), and on what distinguishes them from the two preceding
ones. They bound no economic value but the coherence of the division of time
that `currentEpoch()` will then derive, and the two failures they close are
not of the same nature. `_epochDuration = 0` gives a DEAD contract:
`EPOCH_DURATION` being the denominator of `currentEpoch()`, every read would
revert with panic `0x12`, and the defect would only reveal itself at the first
call, on an immutable that no function can any longer correct.
`_priorityWindow > _epochDuration` gives an INCOHERENT contract rather than a
dead one: the priority window of the outgoing manager would cover more than
the mandate itself, so the priority would never expire and the auction would
never change hands. The boundaries are asymmetric and must be read as such:
`_epochDuration` is bounded by a STRICT `>` and from below only (zero
refused, `1` accepted, no upper bound), whereas `_priorityWindow` is bounded
by a `<=` (a window equal to the entire epoch passes, a zero window too).
Section `III.C` does not repeat the cases with a single faulty argument,
already held by `III.A` and `III.B`, which decode the name of the error; it
closes what those cannot see, the case where several arguments are out of
bounds at the same time. Two cases suffice: both faulty clock arguments yield
`ZeroEpochDuration` (`Pool.sol:72` before `73`), and a faulty fee band WITH a
faulty clock yields `FeeTooHigh`, the fee pair preceding the clock pair in the
body of the constructor (`Pool.sol:70-71` before `72-73`). This second case is
the only one in the whole file to establish the order BETWEEN the two families
of guards, and not between two neighbouring guards.

The third is a tooling detail that stings, of the same kind as the
`vm.expectRevert` of `Pool.safeERC20.t.sol`.
`viem.assertions.revertWithCustomError` does not work on a DEPLOYMENT: this
matcher reads a `ContractFunctionRevertedError`, which viem builds only for a
function call. A deployment that reverts surfaces as a
`TransactionExecutionError`, and the revert data is never decoded there; the
raw selector lives further down the `cause` chain, on the error that the
Hardhat simulator grafts onto it. The file therefore climbs this chain up to
the first hexadecimal data, then decodes it with `decodeErrorResult` against
the contract's real ABI, read from the compilation artifact
(`artifacts.readArtifact("Pool")`) and not from a valid pool that would have to
be deployed for this purpose alone. The discarded route is the same as in the
section on panics: searching for the name of the error in the TEXT of the
message. It would pass, and for the wrong reason.

`Pool.currentEpoch.test.ts` calls for three remarks.

The first bears on the tool that advances time. The file does not use
`networkHelpers.time.increase(delta)` but `time.setNextBlockTimestamp(target)`
followed by a `mine()`, encapsulated in a `warpTo` helper. The reason is the
boundary: it plays out to the SECOND, and a relative delta would drift by the
second consumed by each preceding transaction of the test (a `mint`, an
`approve`, a `pause`). An absolute target, placed from `GENESIS` read from the
chain, makes the assertion bear on exactly the value that the comment
announces. `GENESIS` itself is never recomputed from the test's clock:
recomputing it would amount to reimplementing the line under test, exactly
what the `addLiquidity` file refuses to do on `Math.ceilDiv`.

The second bears on section `II`, which is the heart of the file and not one
section among others. Everywhere else within an epoch, an integer division by
a constant can only be wrong if it is grossly wrong, and the first test to
come along would see it. It is at the second of the rollover that an error of
one notch becomes visible, and nowhere else: hence three pairs of cases rather
than one, around the first rollover (`GENESIS + 14399` is still worth `0`,
`GENESIS + 14400` is worth `1`), around the second (`28799` -> `1`, `28800` ->
`2`), then eight epochs further. The two `it` of a pair are read together:
each alone proves a value, the pair locates the boundary.

The third is an assumed risk of the protocol, which section `III.B` freezes
rather than flags. `currentEpoch()` reads only `block.timestamp`, `GENESIS` and
`EPOCH_DURATION` (`Pool.sol:92-94`): none of the three knows `Pausable`, so
the auction clock keeps running during a pause. A manager who has won the
auction sees their mandate elapse without being able to act if the owner
pauses the pool, and does not recover the lost time. The opposite choice would
cost more than it brings: freezing the counter would require storing the
cumulative paused time, hence a write at each rollover, and `currentEpoch()`
would cease to be derivable off-chain by a simple calculation on `GENESIS`.
The section verifies it from two angles, because one is not enough: that the
counter ADVANCES while paused (three epochs elapsed, it is worth `3`), and
that it advances AT THE SAME INSTANTS (at `GENESIS + EPOCH_DURATION - 1` it is
still worth `0`, as outside a pause). A contract that had tried to compensate
for the pause, even partially, would shift that boundary without the sole
assertion "the counter moved" seeing it.

### Fixture duplication across test files

`Pool.removeLiquidity.test.ts`, `Pool.swap.test.ts`, `Pool.pause.test.ts`,
`Pool.manager.test.ts`, `Pool.setFee.test.ts`, `Pool.constructor.test.ts` and
`Pool.currentEpoch.test.ts`
each redefine their own fixtures and helpers
(`deployTokensAndPool`, `mintAndApprove`, `readReserves`, `readBalances`,
`assertPanic`, `deploySeededPoolFixture`, `deployImbalancedPoolFixture`...),
identical to those of `addLiquidity`, rather than importing them from a
shared module. This is deliberate. Each test file opens its own network
connection through its own call to `network.create()` (see the `hardhat`
skill): it is this connection that carries the state of the simulated
blockchain and the cache of `networkHelpers.loadFixture`. A fixtures module
shared between the three files would have to either bind to an arbitrarily
chosen connection (coupling files meant to be independent of one another), or
rebuild its fixtures from the calling file's connection on every import
(losing the point of sharing). In both cases, a file that fails or is
modified can break another with no obvious logical link. The duplication has
a cost (a second place to maintain if `Pool.sol` changes), but it is safer
than an implicit coupling between two suites that must be able to run, fail
and evolve separately.

### Solidity panics: how they are caught

Several cases of the suite, spread over the three files, expect a Solidity
panic (`Panic(uint256)`) rather than a named error: `0x11` for an arithmetic
overflow or underflow (both produce the same code, Solidity does not
distinguish "too large" from "too small" in its panic), `0x12` for a division
by zero, `0x32` for an out-of-bounds array access. A panic is an ABI error
like any other: viem decodes it and exposes its `errorName` (`"Panic"`) and
its argument (the numeric code, as a `bigint`) on a
`ContractFunctionRevertedError`, somewhere in the `cause` chain of the error
thrown by the `write` call. The `assertPanic` helper walks up this chain until
it finds it, then compares `errorName` and `args[0]` to the expected code.

Route explicitly ruled out: searching for the hexadecimal code (`"0x11"`) by
regular expression in the error message. This pattern can appear anywhere
else in the same message (an address, a hash, another hexadecimal amount): a
test written that way can pass for the wrong reason, without having checked
the actual structure of the error. Checking `errorName` and the decoded
argument on the ABI error, rather than the message text, is what makes the
test reliable.

## Edge cases covered, by function

### `constructor`

**Values frozen at construction**

- `EPOCH_DURATION`, `PRIORITY_WINDOW`, `MIN_FEE_NUM`, `NOMINAL_FEE_NUM`,
  `treasury` and `owner()` read back one by one through their getter, one
  assertion per value. The two pairs of consecutive arguments of the same type
  (`14400` / `12`, then `1` / `5`) carry deliberately very different values:
  a transposition makes both tests of the pair fail, not just one
- `owner()` is not set by a line of `Pool.sol` but by `Ownable(_owner)` in the
  constructor header (`Pool.sol:66`). What is tested is therefore not OZ,
  which is out of scope, but the wiring: that it is indeed the SEVENTH argument
  that arrives there, and not `msg.sender` by default
- `GENESIS` equals the timestamp of the deployment BLOCK (`Pool.sol:67`), read
  from the chain and never recomputed from the test clock: under automine one
  transaction makes one block, so the `latest` block read right after
  deployment is the deployment block. A second assertion, redundant with the
  first, requires `GENESIS > 0`: it alone survives the hypothesis in which the
  block read would return zero, a case where the equality would pass on a
  constructor that assigned nothing
- `feeNum` equals `_nominalFeeNum` at deployment (`Pool.sol:77`): the pool
  starts at the nominal rate without any dedicated argument saying so.
  Checked twice, against the expected value and then against
  `NOMINAL_FEE_NUM()`, this second form asserting the starting equality
  independently of the value
- `token0` / `token1` / `token2` take `_tokens` in order, in a single
  assertion over the three: what is asserted is an ORDER (index 0 = WBTC,
  1 = cbBTC, 2 = LBTC), and an order cannot be broken down into three
  independent tests without losing what it asserts
- NOT tested, out of scope: `OwnableInvalidOwner` on `_owner == address(0)`
  (decided by OZ, not by `Pool.sol`) and the ERC-20 names `"MerionLP"` /
  `"MRNLP"`, hard-coded in the constructor header and with no argument to
  check

**Reverts**

- `_nominalFeeNum = 25` passes (`25 * 2 = 50`, exactly `MAX_FEE_NUM`), and the
  test reads `NOMINAL_FEE_NUM` back rather than merely observing the absence
  of a revert: a constructor that silently clamped the value would otherwise
  pass
- `_nominalFeeNum = 26` reverts (`26 * 2 = 52 > 50`): `FeeTooHigh`
- `_minFeeNum = 25` passes, `_minFeeNum = 26` reverts: `EmptyFeeBand`. Same
  boundary as for `_nominalFeeNum`, the two `require`s being literally the
  same inequality
- each guard emits ITS error, and not that of the other argument: the name is
  decoded from the four bytes returned, not searched for in the message text
- guard order: the two out-of-range arguments both fail with `FeeTooHigh`,
  `_nominalFeeNum` being checked first (`Pool.sol:70` before `71`)
- `_epochDuration = 0` reverts: `ZeroEpochDuration` (`Pool.sol:72`). Without
  this guard the deployment would pass, and `currentEpoch()` would revert with
  panic `0x12` on the first read, on an immutable that cannot be corrected
- `_epochDuration = 1` passes: the guard is a strict `>` with no upper bound,
  it says nothing about how sensible the duration is. The test reads
  `EPOCH_DURATION` back rather than merely observing the absence of a revert,
  since a silent clamp would otherwise pass
- `_priorityWindow == _epochDuration` passes: the `require` is a `<=`
  (`Pool.sol:73`), the window may cover the entire epoch
- `_priorityWindow = _epochDuration + 1` reverts: `PriorityWindowTooLong`.
  Beyond this bound the outgoing manager's priority would never expire, and
  the auction would never change hands
- `_priorityWindow = 0` passes: no lower bound. This is the deployment where
  the outgoing manager has no priority, the auction being open to all from the
  first second of each epoch
- guard order, two cases: `_epochDuration = 0` with a non-zero
  `_priorityWindow` makes both clock guards faulty and fails with
  `ZeroEpochDuration` (`Pool.sol:72` before `73`); a faulty fee band WITH a
  faulty clock fails with `FeeTooHigh`, the fee pair preceding the clock pair
  (`Pool.sol:70-71` before `72-73`)

**Edge cases**

- `_nominalFeeNum = 0` and `_minFeeNum = 0` deploy without a revert: neither
  guard has a lower bound (`0 * 2 = 0 <= 50`). This is not an oversight. Three
  of the five TypeScript files deploy at zero fee
  (`deployZeroFeeTokensAndPoolFixture`) to isolate the constant-product
  arithmetic from the fee noise: without this zero, all their hand-set values
  would have to absorb an additional truncation. The `[0, 5]` band is
  therefore a legitimate state of the contract
- `treasury` and `owner()` are two distinct roles in the fixture, and
  `treasury()` is none of the three other accounts (`deployer`, `depositor`,
  `other`). On a deployment where `treasury == owner`, a crossed assignment
  between the two would go unnoticed and the wiring test would prove nothing
  any more

### `currentEpoch`

**The starting epoch**

- `currentEpoch()` equals `0` on the deployment block: `(GENESIS - GENESIS) /
  EPOCH_DURATION = 0`. The deployment epoch is `0`, numbering does not start
  at `1`, and the rest of the file counts rollovers from this origin
- `currentEpoch()` still equals `0` at `GENESIS + 1`: without this case, a
  contract that returned `block.timestamp - GENESIS` without dividing would
  pass the previous one (`0 - 0 = 0`) and fail only much later

**The boundary**

- at `GENESIS + EPOCH_DURATION - 1` the counter still equals `0`
  (`14399 / 14400 = 0`), at `GENESIS + EPOCH_DURATION` it equals `1`
  (`14400 / 14400 = 1`). The pair is the core of the file: the bound is
  inclusive on the next-epoch side, an epoch lasts `EPOCH_DURATION` full
  seconds, from its first instant included to the first instant of the next
  excluded
- same pair at the second rollover (`28799` -> `1`, `28800` -> `2`): it is
  not `GENESIS` that is a special case, it is the formula that is uniform
- in the middle of epoch `7` (`108000 / 14400 = 7.5` -> `7`) and at its last
  second (`115199 / 14400 = 7`): the division holds beyond the first counter
  turn, and the gap between two rollovers does not drift

**Clock properties**

- the reading is monotonic: four readings separated by UNEQUAL jumps (half an
  epoch, one second, three epochs) never decrease. `block.timestamp` does not
  go backwards and `GENESIS` is immutable, so integer division by a positive
  constant preserves order
- two readings in the SAME block return the same value: a front end can read
  `currentEpoch()` several times to compose a display without mixing two
  mandates
- the clock does not stop under pause, and this is DELIBERATE (see the
  dedicated note above): on a seeded pool then paused, the counter equals `3`
  after three epochs have elapsed, and the boundary stays at the same second
  as outside pause
- the reading has no side effect: on a seeded pool, the four mutable values of
  the contract (`reserves`, `feeNum`, `lastSetFeeEpoch`, `totalSupply`) are
  identical before and after several calls. `currentEpoch()` is `view`, so the
  call goes out as an `eth_call` and costs nothing: otherwise the auction bot
  would pay gas to read the time
- the counter is not stored: five epochs later, `GENESIS` and `EPOCH_DURATION`
  are unchanged, and these are the only two terms of the formula that are not
  `block.timestamp`. This is what makes the epoch recomputable off-chain
  without ever querying the contract, and what guarantees that no epoch can be
  "skipped" for lack of a caller

### `feeInForce`

**What the TypeScript layer can say (`Pool.feeInForce.test.ts`)**

- at deployment, the view returns the `_nominalFeeNum` passed to the
  constructor, on two pools deployed at `5` and at `20`: the value follows the
  argument of the pool queried, it is not engraved in the ABI nor shared
  between deployments. A weak assertion, acknowledged as such, since
  `NOMINAL_FEE_NUM` is itself a constructor immutable: a
  `return NOMINAL_FEE_NUM` would pass it too
- at epoch `0`, `feeInForce()` and the raw getter `feeNum()` agree. The two
  branches of the ternary coincide at that instant, so the agreement does NOT
  say which branch was taken; what it fixes is that a front end reading either
  getter during the first epoch displays the same figure
- `lastSetFeeEpoch()` is indeed exposed publicly and equals the sentinel
  `type(uint32).max` at deployment (AUDIT F7; the constructor now writes it,
  where it used to leave the default zero)
- at epoch `1` then in the middle of epoch `42`, the view always returns
  `NOMINAL_FEE_NUM`, and the only block mined between deployment and the
  reading is EMPTY: nobody paid for a reset-to-zero `SSTORE`
- the reading has no side effect: on a seeded pool then paused, `reserves`,
  `feeNum`, `lastSetFeeEpoch` and `totalSupply` are identical before and after
  several calls separated by a jump of five epochs
- the pause does not change the value returned. `feeInForce()` does not carry
  `whenNotPaused`, and this is DELIBERATE: the pause stops what moves value, it
  need not blind a front end or a bot that wants to display the fee during the
  incident, exactly as the clock keeps running under pause

**What only the Solidity layer can say (`Pool.feeInForce.t.sol`)**

- the packing is real: a write of ONE SINGLE 32-byte word moves `feeNum` AND
  `lastSetFeeEpoch` together; at deployment the raw word equals exactly
  `NOMINAL_FEE_NUM`, which fixes the bit order (`feeNum` in the low-order
  bits, `lastSetFeeEpoch` shifted by `16`) and shows that nothing else shares
  this slot; the word read back by `vm.load` is bit for bit the one that was
  written
- the "current mandate" branch does return `feeNum`: at epoch `3`, slot forged
  to `(feeNum = 21, lastSetFeeEpoch = 3)`, the view returns `21` and not the
  nominal `5`. This is THE test of the file, the only one a
  `return NOMINAL_FEE_NUM` fails
- the rollover is free: one `EPOCH_DURATION` later, without a single call
  (`vm.warp` is a cheatcode, not a transaction), the view flips back to the
  nominal by itself while raw `feeNum` still equals `21`, `lastSetFeeEpoch`
  still `3`, and the ENTIRE SLOT is identical bit for bit. Zero `SSTORE`: this
  is the exact formulation of the freeness
- the boundary is played to the second: at `GENESIS + 4 * EPOCH_DURATION - 1`
  the mandate of epoch `3` is still in force, at
  `GENESIS + 4 * EPOCH_DURATION` it is stale. Bound inclusive on the
  next-epoch side, like that of `currentEpoch()`
- fuzz of both halves: outside its epoch a mandate is worth nothing whatever
  its content (`feeNum` bounded by `MAX_FEE_NUM`, forged epoch bounded by
  `type(uint32).max` and different from the current epoch); inside its epoch it
  applies, whatever its content
- type bounds: `lastSetFeeEpoch` forged to `type(uint32).max` leaves the view
  on the nominal as long as `currentEpoch()` is below it, and does return the
  mandate's `feeNum` when `vm.warp` brings `currentEpoch()` exactly to this
  ceiling. The case where `currentEpoch()` EXCEEDS `type(uint32).max` is left
  as a comment in the file rather than as a test: it would require about
  `1.96` million years of `block.timestamp`, and it would change nothing: the
  comparison promotes the `uint32` to `uint256`, so beyond the ceiling
  `lastSetFeeEpoch` can never again equal `currentEpoch()`, the view freezes
  on `NOMINAL_FEE_NUM`, with no wrap-around or epoch collision

### `addLiquidity`: empty pool

- seeding with equal amounts: `amounts[0] = amounts[1] = amounts[2] = _amount`
  (`Pool.sol:93`), with no reading of any target or anchor;
  `mintedShares = 3 * _amount - MINIMUM_LIQUIDITY` (`Pool.sol:91`)
- minimal deposit: `3 * _amount < MINIMUM_LIQUIDITY` underflows into an
  arithmetic panic (`0x11`), not a named error. The threshold is therefore
  `334`: `3 * 333 = 999 < 1000`
- `_amount > type(uint72).max` on an empty pool: `ReserveOverflow`. AUDIT
  F8: the seeding branch carried NONE, unlike the `supply != 0` branch and
  `swap`, and the `uint72(amounts[i])` cast silently truncated; the first
  observable failure was then the missing allowance at `safeTransferFrom`, and
  this suite documented it as such. The `require` is now placed AT THE HEAD of
  the branch, before the `3 * _amount` and before any transfer: it therefore
  fires first, with no mint or approve. The case remained unexploitable with
  the current basket (mocks capped at `21,000,000e8` by `ERC20Capped`, far
  below `uint72.max` ~`4.7e21`), but it was a dependency on the TOKEN and not
  an invariant of the POOL
- `_minShares` strictly greater than the minted shares: `BadSlippage`
- `_minShares` exactly equal to the minted shares: accepted, no revert
- guard order: on the seeding branch, `BadSlippage` (`Pool.sol:92`) is the very
  first check, before any write and any transfer: an unsatisfiable
  `_minShares` reverts without any `approve` being needed, which proves this
  order
- `_anchorIndex` out of bounds (99) on an empty pool: no revert, the deposit
  succeeds and mints exactly what it would have minted with `anchor = 0`. On
  the `supply == 0` branch, `_anchorIndex` appears in no expression: it has
  literally nothing to collide with

### `addLiquidity`: seeded pool

- second depositor: shares proportional to the first
- on a freshly seeded pool, `mintedShares` is identical for the three anchors,
  the three reserves being equal there
- insufficient approval on a single one of the three tokens: ERC-20 revert
  (`ERC20InsufficientAllowance`)
- `_amount == 0`: `ZeroOutput`. Until 2026-08-15 this was a transaction with
  no effect (no share minted, no transfer) that nonetheless emitted a phantom
  `AddedLiquidity`, and four edge cases documented it here. The
  `mintedShares > 0` guard (`Pool.sol:104`) replaces them with a single
  revert, and the case has changed section: it is no longer a tolerated limit,
  it is a refusal. The guard lives only in the `supply != 0` branch; on the
  seeding branch `3 * _amount - MINIMUM_LIQUIDITY` cannot equal zero (it
  underflows first, see above), a `require` there would be dead code
- `_anchorIndex` out of bounds on a seeded pool: panic `0x32`, out-of-bounds
  access of a memory array (unlike the empty pool, where the same index is
  simply never read)
- rounding up to the integer ceiling (`Math.ceilDiv`, `Pool.sol:108`): each
  non-anchored leg draws at least the truncated value, and one more unit as
  soon as the remainder is non-zero. The depositor pays the rounding, not the
  pool
- pool unbalanced by a prior `swap`: composition preserved and shares
  proportional whatever the anchorIndex; quantified consequence of the choice
  of anchor (the rarest of the three vs the most abundant)

### `removeLiquidity`

**Blank pool**

- `totalSupply() == 0`: `NotBootstrapped`, guard placed before the division by
  `totalSupply()`: a branch unreachable once the pool is seeded
  (`MINIMUM_LIQUIDITY` is never burned), but very real on a freshly deployed
  contract

**Reverts**

- `_burnedShares` greater than the withdrawer's LP balance, or a withdrawer
  with no shares at all: `ERC20InsufficientBalance` (the error comes from
  `Pool` itself, which is the LP token)
- `_minOut[i]` strictly greater than the outgoing amount, on each of the three
  indices: `BadSlippage`
- guard order: a withdrawal that is both too large (`> LP balance`) and too
  demanding in `_minOut` fails with `BadSlippage`, never
  `ERC20InsufficientBalance` (the slippage loop runs before the `_burn`,
  `Pool.sol:124-129`)
- `_burnedShares` greater than `totalSupply()` itself (not just the
  withdrawer's balance): arithmetic panic (`0x11`), not
  `ERC20InsufficientBalance`: the reserve decrement (`Pool.sol:127`)
  underflows before the `_burn` (`Pool.sol:129`) has any chance to run

**Edge cases**

- `_minOut` exactly equal to the outgoing amounts: accepted, no revert
- `_burnedShares == 0`: transaction with no effect (no transfer, reserves and
  `totalSupply` unchanged), but the event is emitted all the same
- integer rounding always in favour of the pool (a share burned in isolation
  may return no token, the share is still removed from `totalSupply`)
- full withdrawal of a depositor's "free" balance: leaves a non-zero residue
  in each reserve (`334` units on each of the three on the seeded
  fixture, guaranteed by `MINIMUM_LIQUIDITY`, never burned)
- nobody can burn the shares held by the dead address (no account alone holds
  `totalSupply()`)
- a holder who received their shares by a plain ERC-20 `transfer` (without ever
  having deposited) can withdraw: `removeLiquidity` has no access control
- two successive withdrawals of the same quantity of shares return exactly the
  same amounts (the `reserves[i] / totalSupply` ratio is invariant under a
  withdrawal, the value of a share does not move)

**Unbalanced pool**

- withdrawal of 10% of `totalSupply`: returns 10% of each reserve, pool
  composition unchanged
- withdrawal returns strictly more of the abundant asset than of the scarce
  asset
- amount that does not divide `totalSupply` cleanly: the three `amountsOut` are
  truncated independently, checked with hard-coded values
- the `RemovedLiquidity` event carries three distinct amounts (the check on a
  balanced pool can only show three equal amounts)

**Conservation properties**

- round trip addLiquidity then removeLiquidity: never returns more than what
  was deposited, on each of the three tokens
- a third party who makes a round trip of swaps leaves fees in the reserves;
  the pool's sole LP benefits from it at withdrawal

### `swap`

**Structural guards**

- blank pool, `_amount > 0`: `ZeroOutput` (`Pool.sol:142`): without this
  guard, the incoming `transferFrom` executed and the swapper paid to receive
  nothing
- blank pool, `_amount == 0`: panic `0x12`, the denominator
  `amountAfterFee + reserves[_indexIn]` (`Pool.sol:140`) equals `0 + 0` and the
  division precedes all `require`s
- `InsufficientReserve` (`Pool.sol:143`): unreachable through the ABI,
  documented in a comment and referred to the Solidity layer (see the
  discussion above)

**Reverts**

- `_minOut` strictly greater than `amountOut`: `BadSlippage`
- `_amount == 0` on a seeded pool: `ZeroOutput` (end of the phantom `Swapped`
  event, which the front end reads as a data source)
- `_amount == 1` with `feeNum = 5`: `amountAfterFee` truncates to 0, hence
  `ZeroOutput`: before the guard, the unit was pocketed by the reserve
- insufficient allowance or balance on the input token: ERC-20 errors, raised
  by the token and decoded with its ABI, not that of the pool
- `_indexIn` or `_indexOut` out of bounds: panic `0x32`, on the MEMORY array
  `cachedReserves`, before any transfer (so no `approve` is required to reach
  it)
- `reserves[_indexIn] + _amount > type(uint72).max`: `ReserveOverflow`
- guard order, two cases: a dust amount with an unreachable `_minOut` fails
  with `ZeroOutput`, and an amount that overflows `uint72` with the same
  `_minOut` fails with `ReserveOverflow`, never `BadSlippage`, which is
  checked last (`Pool.sol:156`), after the band loop (`Pool.sol:151-154`).
  This is the reverse order of `addLiquidity`, where slippage comes first so
  as not to run the rebalancing loop for nothing; in `swap` there is no loop
  to save, so the order follows the information returned to the caller

**Edge cases**

- `_minOut` exactly equal to `amountOut`: accepted
- `_indexIn == _indexOut`: accepted, deliberately unguarded (see above)
- for an identical input, a pool at `feeNum = 0` returns strictly more than a
  pool at `feeNum = 5`
- an input far above the reserves (`2e10` on reserves of `1e10` each) now fails
  with `CeilingTouched(0)` on the incoming leg, brought to `69.21%` of the sum:
  see the dedicated note above on this change of nature
- price impact: two identical successive swaps, the second returns strictly
  less than the first

**Unbalanced pool**

- from token0 (the most abundant after the fixture's prior swap), buying the
  scarcest of the other two (token2, `5,925,925,925`) returns strictly less
  than buying the intermediate one (token1, `7,407,407,407`), for an identical
  input of `1e10` (hard-coded amounts, computed by hand); the `Swapped` event
  does carry these amounts

**Bands (floor `floor = 13`, ceiling `ceiling = 53`)**

- a `0 -> 2` of `800e8` pushes the INCOMING leg to `57.94%`, above the ceiling:
  `CeilingTouched(0)`
- a `1 -> 2` of `800e8` pushes the OUTGOING leg to `12.71%`, below the floor:
  `FloorTouched(2)`. Indices `0` and `1` pass both their checks before the loop
  reaches the faulty index
- a nominal `0 -> 2` of `100e8` leaves all three legs in band
  (`43.68%` / `32.35%` / `23.96%`): a non-regression case, checked on the
  resulting reserves and not on the mere absence of a revert
- a swap that dilutes ONLY the uninvolved leg out of its band, the two active
  legs each remaining in theirs: on a pool seeded at equality and with no fees,
  two preparations (`1 -> 0` of `50e8`, `2 -> 0` of `47e8`) park token0 at
  `13.247%`, then a `1 -> 2` of `35e8` drops it to `12.97%` without a single
  satoshi of its reserve moving: `FloorTouched(0)`

**Conservation properties**

- round trip `0 -> 1 -> 0` at `feeNum = 5`: the swapper recovers strictly less
  than they put in; at `feeNum = 0`, never more (only integer truncation still
  plays, hence a `<=` and not a `<`)
- the product `reserves[_indexIn] * reserves[_indexOut]` never decreases
- the swapper's LP balance stays zero: `swap` never touches the LP token

### `pause` / `unpause`

**Access control**

- a third party calls `pause()`: `OwnableUnauthorizedAccount`
- a third party calls `unpause()`: `OwnableUnauthorizedAccount`

**Wiring**

- the owner calls `pause()`: `paused()` equals `true`. The only assertion that
  distinguishes a wired function from a function with an empty body
- the owner calls `unpause()`: `paused()` goes back to `false`
- NOT tested, out of scope: pausing an already paused pool (`EnforcedPause()`),
  unpausing a pool that is not paused (`ExpectedPause()`), and the emission of
  `Paused` / `Unpaused`. Three behaviours executed by OZ, none decided by
  `Pool.sol`

**Paused pool**

- `addLiquidity`: `EnforcedPause()`, on a blank pool as on a seeded pool
- `swap`: `EnforcedPause()`
- `removeLiquidity`: accepted, checked on the amounts paid out and on the
  reserves afterwards, never on the mere absence of a revert
- guard order: a paused `swap` with an unreachable `_minOut` fails with
  `EnforcedPause()`, never `BadSlippage`. The modifier runs before the body,
  and a single case suffices to establish the preemption
- `setFee` remains callable under pause. Deliberate choice: the pause serves to
  prepare the resumption, and blocking it would force unpausing first and
  setting the rate afterwards, leaving a window in which the pool reopens at
  the rate that the crisis has made unsuitable. The caller is no longer the
  owner but the manager of the current mandate: the test therefore designates
  a manager for epoch `1`, positions itself on the first second of that
  mandate through `setNextBlockTimestamp` (the window is twelve seconds, a
  relative delta would drift), then calls. A counterpart worth knowing: the
  right to write the rate is consumable once per epoch, and it is so during
  the pause as well

**Return to normal state**

- after `unpause()`, `addLiquidity` and `swap` go through again and return the
  same amounts as before the pause: the pause leaves no trace in the state

### `manager()` / `setAuction` / `setManager`

**Reading the current mandate (`manager`)**

- epoch 0, nobody named: `manager()` returns `0x0`
- epoch 0, `managerOf[0]` and `manager()` coincide (both readings go through
  the same slot, and the "managerOf[0] set" portion of the statement is not
  reachable through `setManager` because of the `_epoch > currentEpoch()`
  guard)
- epoch 1, `managerOf[1]` empty: `manager()` returns `0x0` (a mandate for
  epoch 0 does not survive the rollover to epoch 1, by construction of
  `managerOf[currentEpoch()]`)
- epoch 7, `managerOf[7]` set: `manager()` returns that address

**`setAuction`**

- a third party calls `setAuction`: `OwnableUnauthorizedAccount`
- the owner calls `setAuction(X)` on a fresh pool: success, `auction()` returns
  `X`
- the owner calls `setAuction(Y)` after a first set: `AuctionAlreadySet`,
  whatever `Y` is (including the zero address, which would otherwise have the
  side effect of reopening the bootstrap path)
- the owner calls `setAuction(0x0)` on a fresh pool: silent no-op, `auction()`
  stays at `0x0`. This is the bootstrap path, deliberate

**`setManager`: caller**

- non-zero `auction`, `msg.sender == auction`: success
- non-zero `auction`, `msg.sender` other: `NotAuctionOrOwner`
- zero `auction`, `msg.sender == owner`: success (bootstrap path)
- zero `auction`, `msg.sender` other: `NotAuctionOrOwner`
- `auction == msg.sender == owner` (owner sets themselves as auction): success
  on the `msg.sender == auction` branch, the bootstrap path no longer being
  usable

**`setManager`: substantive guards**

- `_who == 0x0`: `ZeroManager`, guard placed before the one on `_epoch`
- `_epoch == 0` at deployment (`currentEpoch() == 0`): `EpochAlreadyStarted`,
  strict
- `_epoch == 0` after a warp to epoch 1: `EpochAlreadyStarted`, past epoch
- `_epoch == 1` at deployment: success, boundary inclusive on the future side
- `setManager(1, X)` then `setManager(1, Y)`: the second reverts
  `ManagerAlreadySet`, the first appointment holds
- `setManager(1, X)` then, AFTER a warp of one full epoch, `setManager(2, Y)`:
  both succeed, distinct epochs. The warp is not cosmetic. AUDIT F6: the owner
  path is now bounded to `currentEpoch() + 1` (`OwnerEpochTooFar`), so the
  owner can no longer lay down a schedule of managers in advance; each
  additional appointment costs them one epoch of real time. The bound itself
  is the subject of `test/Pool.security.t.sol`, this test only carries its
  consequence on the original statement

**`ManagerSet` event**

- `setManager` success: exactly one `ManagerSet(epoch, who)` emitted, both
  args indexed
- `setManager` revert: no `ManagerSet` emitted, `managerOf[epoch]` stays at its
  value from before the call

### `setFee`

**Nominal path (`Pool.setFee.test.ts`)**

- the manager of epoch `1`, named by the owner, calls at offset `0` of their
  mandate: `feeNum` takes the value, `lastSetFeeEpoch` takes `1`, and
  `feeInForce()` returns the new base. Three distinct readings of the same
  effect, and none replaces the other two: a `setFee` that wrote `feeNum`
  without stamping `lastSetFeeEpoch` would pass the first and make the rate
  invisible to `feeInForce()`
- `FeeSet(epoch, manager, oldFee, newFee)`: the first two arguments indexed,
  checked with all four values

**The third argument of `FeeSet` is the RAW field, not the fee in force**

- at the second mandate, the pool charges `NOMINAL_FEE_NUM` (the rate of the
  previous epoch is stale) but raw `feeNum` still carries `20`, no write
  having reset it to zero at the epoch change. `FeeSet` emits this raw field
  (`Pool.sol:172`): its `oldFee` therefore equals `20` whereas the protocol
  was charging `5` the second before. An indexer that rebuilt the fee history
  from this argument would be mistaken. The suite pins the ACTUAL behaviour,
  the discrepancy is flagged, not fixed

**The four guards, one by one**

- `NotManager`: the pool owner, any third party, and the manager of ANOTHER
  mandate (named for epoch `2`, calling during epoch `1`) are all refused. The
  third case is the one that distinguishes "manager" from "manager OF THE
  CURRENT MANDATE": the guard compares against `manager()`, that is
  `managerOf[currentEpoch()]`, not against "appears somewhere in the mapping".
  `setFee` is NO LONGER a power of the owner
- `OutsidePriorityWindow`: the boundary is pinned to the second. At offset
  `PRIORITY_WINDOW - 1` (that is `11`) the call passes and sets the rate, at
  offset `PRIORITY_WINDOW` (that is `12`) it reverts. Exclusive bound, twelve
  seconds open from offset `0` to offset `11`. The coarse case, the middle of
  the epoch, is tested too
- `FeeAlreadySetThisEpoch`: two calls in the same window, offsets `0` and `1`
  set explicitly, the second reverts and the first rate holds. The right is
  CONSUMABLE, not correctable. Counterpart: the SAME manager, re-elected for
  epoch `2`, calls `setFee` again in the window of this new mandate: the guard
  bounds the right to a mandate, not to an address
- `FeeOutOfBand`: `MIN_FEE_NUM - 1` (that is `0`) and
  `MAX_FEE_NUM / UNBALANCE_FACTOR + 1` (that is `26`) revert with BOTH
  arguments of the error checked; the bounds `1` and `25` pass, inclusive on
  both sides
- `MAX_FEE_NUM` itself (that is `50`) reverts. This is the certification
  defense point of the section: two ceilings coexist and do not say the same
  thing. `MAX_FEE_NUM` bounds what a TAKER can pay and is used by the
  constructor to validate `_nominalFeeNum` and `_minFeeNum`;
  `MAX_FEE_NUM / UNBALANCE_FACTOR` bounds what a MANAGER can write. A `setFee`
  that had bounded on the former would pass all the other tests of the file

**The guard order is the one that is written**

- the owner calls OUTSIDE the window: `NotManager`, and not
  `OutsidePriorityWindow`. The certification defense case: it is the access
  guard, evaluated FIRST, that closes the bootstrap. AUDIT F7: mandate `0` is
  no longer the trap it was: `lastSetFeeEpoch` equals the sentinel
  `type(uint32).max` at deployment, no longer `0`, so the uniqueness guard no
  longer fires wrongly against the manager of the first epoch
- the manager calls `setFee` again outside the window after having already set
  the rate: `OutsidePriorityWindow`, and not `FeeAlreadySetThisEpoch`
- the manager calls `setFee` again INSIDE the window with an out-of-band value:
  `FeeAlreadySetThisEpoch`, and not `FeeOutOfBand`

**Mandate `0` has no rate, and cannot have one**

- STRUCTURAL consequence of `setManager`, not of a guard in `setFee`: the
  appointment requires `_epoch > currentEpoch()` (`Pool.sol:129`), a strict
  one, and `currentEpoch()` is already `0` on the deployment block. The chain
  is established by facts, link by link: `setManager(0, X)` reverts
  `EpochAlreadyStarted`, `manager()` returns `0x0` during epoch `0`, and
  `setFee` reverts `NotManager` there from the owner as from a third party
- the pool therefore goes through its first epoch at the constructor's nominal
  rate, and this cannot be made up by design. At that instant the window is
  WIDE OPEN and the uniqueness guard is false: only the access guard closes the
  way

**A rate never carries over to the next mandate (rule `E1`)**

- a manager sets the rate for epoch `1` at `20`; at epoch `2`, reached by an
  EMPTY block, `feeInForce()` returns `NOMINAL_FEE_NUM` while raw `feeNum`
  still equals `20`. The two sides are tested separately: it is their
  conjunction that describes the lazy reset: the view falls back, the raw field
  remains, and nobody pays an `SSTORE`
- re-election changes nothing here: the same account, manager of epochs `1` and
  `2`, finds the pool at the nominal at the start of their second mandate as
  long as they have not called `setFee` again. Winning two mandates in a row
  does not avoid sending two transactions

**Pause**

- `setFee` remains callable on a paused pool: no `whenNotPaused`, deliberate
  (`Pool.sol:150-151`). A single `it` here, which checks that the guard has not
  been added since; the promise itself, with its full argument, is carried by
  `Pool.pause.test.ts` II.D and is not duplicated

**What only the Solidity layer can say (`Pool.setFee.t.sol`)**

- any value of the `[MIN_FEE_NUM, MAX_FEE_NUM / UNBALANCE_FACTOR]` band is
  written as is AND stamps the current epoch
- any value strictly above the manager's ceiling reverts `FeeOutOfBand`, up to
  `type(uint256).max`, and leaves no trace in `feeNum`. Below `MIN_FEE_NUM` the
  domain contains only ONE value, `0`, so this case is written WITHOUT fuzz: a
  `bound(x, 0, MIN_FEE_NUM - 1)` there would be a facade fuzz, and it would
  produce an EMPTY interval on a fixture where `MIN_FEE_NUM` equalled `0`
- any address other than the current mandate's manager reverts `NotManager`,
  the owner and the test contract included; and any drawn address that
  receives a real mandate for the NEXT epoch is refused during this one
- the window lets through if and ONLY if the offset is strictly below
  `PRIORITY_WINDOW`, expressed as an equivalence over
  `[0, 2 * PRIORITY_WINDOW]`: a narrow and deliberate domain, see the section
  of the file below, then swept one-sidedly over the rest of the epoch
- the window is measured from the start of the EPOCH, not from `GENESIS`: at
  any epoch drawn between `1` and `1000`, offset `PRIORITY_WINDOW - 1` passes.
  A guard written without a modulo would open the window only once in the
  life of the contract
- the mechanism does not depend on any particular epoch: at an arbitrary
  epoch, a rate from the band different from the nominal applies during its
  mandate, disappears from `feeInForce()` at the next epoch, and survives in
  raw `feeNum`

## Step I.2: fees leaving the reserves

Step I.2 of the worklist (night journal 2026-08-27) introduces three
constants (`UNBALANCE_TOL_BPS`, `PROTOCOL_FEE_BPS`, `SPLIT_DEN`), two
registers (`feesOwed[manager]`, `protocolFeesOwed`), two views
(`effectiveFeeNum`, `get_dy`) and two pull functions
(`claimManagerFees`, `claimProtocolFees`). The migration has an
observable consequence on three existing tests, which were updated
with comments "I.2, decision X, see night journal
2026-08-27":

- `Pool.swap.test.ts`: three tests corrected. The delta of
  `reserves[0]` after a swap is no longer `_amount` but
  `_amount - protocolCut - managerCut`; the difference between the pool's
  ERC-20 balance delta and the reserve delta on the input token
  is exactly `protocolCut + managerCut`; and the `i == j` swap
  now charges a fee (the oral defense becomes "the i==j swap
  is a legitimate call that pays the fee like any other swap, and the
  manager profits from it no more than from the others"). The rest of the
  file is unchanged.
- `Pool.safeERC20.t.sol`: one test corrected (`test_Swap_IndexInTransferFromReturningNothing_Succeeds`).
  The `expectedOut` uses `effectiveFeeNum` and not `feeNum`, and
  `reserves[0]` receives `_amount - protocolCut - managerCut`.
- `Pool.swap.t.sol`: `expectedAmountOut` uses `effectiveFeeNum` instead
  of `feeNum`, and the `amountAfterFee` formula reproduces
  exactly that of the contract (`amount - amount * effective / FEE_DEN`,
  not `amount * (FEE_DEN - feeNum) / FEE_DEN`). The fix aligns the
  test's truncation with the contract's, and eliminates an off-by-one
  of at most one unit on very small amounts.
- `Pool.invariant.t.sol`: `expectedSwapAmountOut` aligned in the same
  way, so that the fuzzer's handler does not disagree with
  `swap()` after the I.2 migration.

The two new files, which cover what none of the previous ones
could say, are:

```
test/Pool.feeSplit.test.ts   I.2 surface, TypeScript side
test/Pool.feeSplit.t.sol     I.2 surface, Solidity side (bounds + invariant I1)
```

`Pool.feeSplit.test.ts` covers `effectiveFeeNum` (six in-band
pairs, six skew pairs, and the strict `>` boundary at 2.00%),
`get_dy` (simulated / executed consistency on a balanced pool, pure view),
and the fee split (registers with and without a manager,
overload, and the two pull functions with their `ZeroFeesOwed`
error messages). `Pool.feeSplit.t.sol` carries the cross-multiplied
bounds (5.2.4 and 10d of the sheet), invariant I1
(`balanceOf(pool, token) >= reserves[token] + protocolFeesOwed[token]
+ sum(feesOwed[m][token])` over several sequences), and the strict
conservation I2. Sections II and IV on the `FEE_DEN` migration
are documented as FIXME and marked `vm.skip(true)`:
`FEE_DEN` is a constant, and the I.2 scope does not include its
parameterisation.

## Step I.4: the rent reaches the LPs

Step I.4 (plan 8c, build-auction.md 5.4 and 4.4, sheet I.4) wires the LP
rent into `Pool.sol`: `notifyRent(uint256)` reserved to the `auction`
(error `NotAuction`), `claimRent()` as pull only (error `ZeroRentOwed`),
a `_update` override that settles the accumulator on both sides at every mint,
burn and transfer, the `RentNotified` / `RentClaimed` events, and the
public state `accPerShare` / `rentRate` / `rentEnd` / `rentLastUpdate` /
`rentLeftOver` / `rentPending` / `rentDebt`. The rent is paid **in MRN**
(18-decimal scale) whereas the LP shares carry 8 decimals, the
reconciliation scale being `1e18` throughout.

Two new files. `test/Pool.rent.test.ts` carries the real user journey: an
LP approves three ERC-20s and deposits, an EOA plugged in as `auction` through
`setAuction` transfers MRN to the Pool then calls `notifyRent` (the Pool is
queried as a composer would; the real auction is tested
in `Auction.test.ts`), time advances through `networkHelpers.time`, the LP
pulls their rent. `test/Pool.rent.t.sol` isolates the MECHANICS of the accumulator
with `vm.warp` to the second: the growth formula of `accPerShare` per
slice, and the ORDER of `_update` (OZ v5 choke point, build-auction.md E5) on
an isolated mint, burn and transfer.

What each group of `test/Pool.rent.test.ts` guards:

- **I] notifyRent: access control and stream setup.** A) any caller
  other than the `auction` (the Pool's owner included) reverts `NotAuction`. B) at the
  first `notifyRent`, `RentNotified` carries `(amount, rate, end)` with
  `rate = amount * 1e18 / EPOCH_DURATION` and `end = now + EPOCH_DURATION`,
  derived from the formula. C) case E4: `notifyRent` while
  `totalSupply() <= MINIMUM_LIQUIDITY` stacks the amount in `rentLeftOver`
  without touching the accumulator or reverting, and a later `notifyRent` with
  live LPs folds this `rentLeftOver` into the new `rentRate`.
- **II] claimRent: the pull.** A) LP present for the whole mandate: ~70% of the closing
  price minus the dust of the dead shares (test 28). B) LP joining at
  9/10 of the mandate: ~10% (test 29). C) `claimRent` with no shares and no
  `rentPending` reverts `ZeroRentOwed`. D) claim twice: the second reverts
  `ZeroRentOwed` (test 31).
- **III] `_update`: the reward goes to whoever held while it ran.**
  A) transfer mid-stream: the sender keeps the accrual of the period
  held, the recipient accumulates only over the later period
  (test 30). B) burn of all shares mid-stream then `claimRent`
  (E5): the accrual held is frozen in `rentPending`, neither stolen nor lost. C)
  mint: an LP arriving after a `notifyRent` has **no** claim on the
  rent from before their arrival (`rentPending` zero, `rentDebt` set to the current
  accumulator), tested mid-stream and after the end of the stream.
- **IV] Settlement timing: nothing is blocked (test 32, SHEET VERSION).**
  A) `notifyRent` during the silence, B) mid-mandate, C) two `notifyRent`
  close together: in all three cases everything ends up distributable and nothing
  is locked beyond the dead dust. Since sheet I.4 defers the tenure
  anchoring to the roadmap, the section **does not require** distribution "over the
  remaining half", only "nothing is blocked". The folding of the tail
  into `rentLeftOver` at the second `notifyRent` is verified as a pure state
  check.
- **V] Solvency (I.4 corollary of invariant I5).** A) after an epoch
  of frequent touches and several claims, the amount claimed stays
  `<= amount` notified and no `claimRent` reverts for insufficient balance.
  B) the Pool's MRN balance covers at every moment every claim still
  claimable.
- **GREEN of the sheet.** A buyer of shares one block before settlement
  collects only a sliver proportional to the time held (not a flat sum), and
  an address that held for the whole mandate then exits its position before
  claiming keeps its entire accrual.

What `test/Pool.rent.t.sol` guards: the growth of `accPerShare` per
slice follows `dt * rentRate / totalSupply()` (single `1e18` scale), the
sum of two slices equals the whole stream, and `_update` captures the sender's
accrual on their PRE-transfer balance while granting the receiver (mint
as well as transfer) NO accrual prior to the instant they receive the shares.
Added to this is the `claimable` view: on a concrete journey it returns, to the wei,
what `claimRent` transfers in the same stroke, and a zero view makes
`claimRent` revert with `ZeroRentOwed` (foundation of the differential
invariant I.6).

**Red state, and the two suspected scale defects.** 22 of the 30 I.4 tests
are red. The expected values are derived from the formula (total distributed
over a whole mandate = `rentRate * EPOCH_DURATION / 1e18 = amount`, split
pro rata to shares and time), never from an observed output; they will
turn green once the scale is realigned. The two suspected points:

1. **`_updateRent` (`Pool.sol`): one factor `1e18` too many.** The line
   `accPerShare += dt * rentRate * 1e18 / supply` rescales `rentRate`,
   which ALREADY carries `1e18` through its own formula (`(amount + rentLeftOver) *
   1e18 / EPOCH_DURATION`) and through the folding of the tail
   (`rentRate * (rentEnd - now) / 1e18`). `claimRent` removes only one `1e18`
   (`balanceOf(x) * accPerShare / 1e18`), so every pull comes out `1e18`
   times too large and `claimRent` reverts for lack of MRN in the Pool. The
   consistent form is `accPerShare += dt * rentRate / supply`. Pinned by
   `test_UpdateRent_AccumulatorGrowsByExactlyDtRateOverSupply`
   (`Pool.rent.t.sol`) and by the whole of section II of `Pool.rent.test.ts`.
2. **`_update` (`Pool.sol`): receiver captured on the POST-transfer balance.**
   The recipient's accrual is captured with `toBalance = balanceOf(to)` READ
   AFTER `super._update`, hence on the balance that already includes the shares
   received. For a new recipient, this credits `value * accPerShare /
   1e18` of rent already earned by the sender at step (2): the same accrual is
   paid twice. The receiver's capture must be done on their
   PRE-transfer balance (symmetrical to step (2) on the sender side), only the debt
   being reset on the post-transfer balance at step (5). Pinned by
   `test_UpdateOnTransfer_...` and `test_UpdateOnMint_...`
   (`Pool.rent.t.sol`), and by III.A / III.C of `Pool.rent.test.ts`.

## Solidity layer: fuzzing, invariants, forged state

The files below carry what the TypeScript layer cannot
reach: an input domain, a chain of calls, a non-conforming ERC-20
return value, or a state that no legitimate sequence produces,
impossible reserves, or a fee mandate that nothing writes yet.

### `Pool.swap.t.sol`: a shared fuzzed domain, not a filtered one

The fixture seeds at `1000e8` per leg. The band loop then caps the
swappable amount well below the historical range of this suite
(`20 000 000e8`): the last accepted amount is exactly
`76,716,541,675`, or about `767.17` BTC. With the three reserves equal,
this threshold is the same for the six `(indexIn, indexOut)` pairs.

This domain is explicitly SHARED rather than filtered by `vm.assume`. On
`[1000, 20 000 000e8]`, only `0.0038%` of draws remain in band: a
`vm.assume` would reject `99.996%` of cases there and empty the fuzz of its
substance while leaving it green. It would moreover have required reimplementing
the contract's formula in the filter, thus sharing its errors with the oracle
it serves. Both halves of the domain are covered: the three nominal tests
below the threshold, `test_FuzzSwapAboveBandsRevertsWithBandError` above it
(which does not require a specific index, the offending leg changing with the amount,
but does require a BAND error, never `ZeroOutput`, `InsufficientReserve`,
`ReserveOverflow` or a panic). `test_MaxInBandAmountIsExactlyTheBoundary`
pins the boundary to the satoshi: `MAX_IN_BAND_AMOUNT + 1` must revert
with `CeilingTouched(0)`, `MAX_IN_BAND_AMOUNT` must pass.

### `Pool.safeERC20.t.sol`: the promise of `SafeERC20`, at four sites

`Pool.sol` declares `using SafeERC20 for IERC20` (`Pool.sol:8`) and exercises it at
eight call sites. Four carry the basket tokens and are the ones this file
interrogates: a `safeTransferFrom` in the `addLiquidity` loop, a
`safeTransfer` in that of `removeLiquidity`, then one of each in `swap`.
The other four are out of scope here: `claimManagerFees` and
`claimProtocolFees` send out basket tokens already collected, `notifyRent`
and `claimRent` carry MRN, the protocol's token, whose implementation is
not an unknown.

What `SafeERC20` promises is not "any odd token reverts", it is a
DISTINCTION: a token whose call succeeds but explicitly returns `false`
must revert (`SafeERC20FailedOperation`), whereas a token whose
call succeeds without returning any data (the USDT case on mainnet) must
be accepted as a success. Testing the "revert" half alone would prove
only that a faulty token causes trouble; it is the second half that shows
why the library exists.

`contracts/MockMisbehavingBTC.sol` is written for this. It deliberately
does NOT implement `IERC20` in the Solidity sense, which lets it choose line by
line what `transfer` and `transferFrom` return: `Normal` (`true`,
conforming), `False` (the transfer happens, the function lies and signals a
failure), `Nothing` (the transfer happens, the function returns nothing, via a
`return(0, 0)` in assembly that bypasses ABI encoding). Two
independent modes, one per function, adjustable mid-test.

The eight tests cross the four sites with the two behaviours. The mock
plays token0 and the other two legs remain ordinary `MockWrappedBTC`s,
to isolate the behaviour at a single site at a time. On the `False` side, all
four revert with `SafeERC20FailedOperation(address(misbehaving))`. On the
`Nothing` side, all four succeed and return exactly what a conforming token
would have returned: `3 * SEED - MINIMUM_LIQUIDITY` shares at seeding, the
amount proportional to the withdrawal, the formula's `amountOut` at swap.

A writing detail, noted in the file because it stings: `vm.expectRevert`
applies to the very NEXT external call. Reading `pool.balanceOf(...)` as an
argument of `removeLiquidity` AFTER arming the expectation would make THAT
read the call expected to fail, when it always succeeds. The balance is therefore
read before arming.

### `Pool.forgedState.t.sol`: what only `vm.store` reaches

Three properties that no legitimate sequence of calls can produce, hence
observable only by forging the reserves slot. The slot is never
hard-coded: it is resolved at runtime by seeding the pool,
recomposing the expected word (`uint72[3]` fits in a single slot, `reserves[0]` in the
low-order bits, `reserves[1]` shifted by 72 bits, `reserves[2]` by 144) then
sweeping the first twenty slots. A layout shift in OZ therefore fails cleanly,
instead of silently writing to the wrong place.

- **`Math.ceilDiv` delivers at least one unit to the dust leg.** Reserves
  forged to `[1 000 000e8, 1, 1 000 000e8]`, deposit of `1e8` anchored on token0.
  `amounts[1] = ceilDiv(1e8 * 1, 1e14)` equals `1`, where a truncation would
  have given `0`: the leg would have received nothing while `mintedShares` remained
  strictly positive (`300 000`, verified by the test), that is, shares
  minted against nothing deposited on this leg. This is the raison d'etre of the
  `ceilDiv` at `Pool.sol:108`, and the state that exhibits it is unreachable
  in the nominal case: seeding is equal, and the bands forbid any swap
  from taking a leg below `13%` of the sum, which, on a pool of
  real size, stays far above a satoshi.
- **A pool already out of band refuses the swap, and the loop points to the right
  leg.** Reserves forged to `[1000e8, 50e8, 1000e8]`: token1 is at `2.44%`,
  far below its floor, the other two at `48.78%` each. A modest `0 -> 2`,
  where token1 is neither input nor output and so does not move by a
  satoshi, reverts all the same with `FloorTouched(1)`, never `CeilingTouched(0)`,
  index `0` passing both its checks, nor a fault on index `2`,
  never reached.
- **`addLiquidity` and `removeLiquidity` do not see the bands.** On the
  same forced state, both remain callable: the loop lives only in
  `swap` (`Pool.sol:151-154`). Being proportional, they do not correct the
  out-of-band ratio, but they do not flag it either. This is exactly the
  trap that `invariant_bandsAlwaysRespected` must be able to reveal.

### `Pool.feeInForce.t.sol`: the proof the TypeScript layer cannot give

Same technique as `Pool.forgedState.t.sol`, same underlying reason (a real
contract state that no legitimate sequence of calls produces), but a different
slot and an INVERTED sweep.

`Pool.forgedState.t.sol` recomposes from the getters the word it looks for,
then sweeps the first twenty slots searching for that value. Here that
would be useless: at deployment, the word sought equals `5`, an integer that
another slot may carry by chance. The sweep therefore WRITES a distinctive word
(`feeNum = 37`, outside the legitimate band, and `lastSetFeeEpoch = 123 456`) into
each candidate slot, checks whether BOTH getters flip together, then
restores the slot before moving to the next. This sweep is already, in itself,
the proof of the packing: if the compiler ever split the two fields,
no write to a single slot could move both of them any more, and
the search would end in a `revert` instead of letting the regression pass
silently. The comment at `Pool.sol:23-28` is never taken at face
value: it is what this file verifies.

Why not the `onlyOwner` `setFee` to move `feeNum`, which would have
avoided any `vm.store`: because it was condemned, along with `lastFeeUpdate` and
`MIN_SET_FEE_DELAY`. A test built on it would have died with it, which is
what happened since; this file, for its part, survived without a line to change. `vm.store`
depends on no condemned organ, and this independence holds also for the
manager `setFee`.

The detail of the six sections of the file is in the edge-case list
above, under `feeInForce`.

### `Pool.setFee.t.sol`: five axes, and a domain not fuzzed at random

`setFee` has three implicit parameters (WHO calls, WHEN they call, WITH
WHAT) and the file devotes one contract to each, plus one contract to the
out-of-norm band and one to independence from the epoch. Nothing exotic in the
technique: `PoolTestBase`, `vm.warp`, `vm.prank`, `bound`. What deserves a word
is the choice of DOMAINS, because two traps lurk there and both
produce a green test that tests nothing.

The first is the EMPTY domain. Below `MIN_FEE_NUM`, there is only a single
value on this fixture, `0`, and there would be none if `MIN_FEE_NUM`
were `0`: `bound(x, 0, MIN_FEE_NUM - 1)` would then underflow, or
worse, always return the same value while passing itself off as a
sweep. This case is therefore hard-coded, with a setup `require` that
fails outright the day the fixture changes `MIN_FEE_NUM`.

The second is the UNBALANCED domain, and it is more insidious. Fuzzing
the offset within the epoch over `[0, EPOCH_DURATION - 1]` to express "the call
passes if and only if the offset is below `PRIORITY_WINDOW`" would give twelve
favourable draws out of fourteen thousand: the "call passes" branch would almost
never be executed, and the test would say "it reverts everywhere" while believing itself
an equivalence. A fuzz in which one branch is reached only with negligible
probability is worth no more than a fuzz with an empty domain.
The equivalence is therefore posed on `[0, 2 * PRIORITY_WINDOW]`, where both
branches are sampled roughly equally and where each draw near
`11` or `12` genuinely tests the `<` of `Pool.sol:154`; the rest of the
epoch is swept separately, by a one-sided test that has nothing to prove
about the boundary.

A third trap, purely mechanical this one, cost a failure while
writing: `vm.expectRevert` applies to the NEXT call, and
`pool.setFee(pool.MAX_FEE_NUM())` makes it apply to the getter's staticcall,
which does not revert. The getter is therefore read into a variable BEFORE arming the
cheatcode. Same discipline as `Pool.safeERC20.t.sol`, which reads `burnedShares`
before arming.

The detail of the five sections is in the edge-case list above, under
`setFee`.

### `Pool.depeg.t.sol`: what the bands are worth against a real depeg discount

The most argumentative piece of the suite, and the only one that answers the
question a jury will ask: `13` and `53`, why these numbers, and what
do they let through.

The model fits in one line. The three tokens aim at parity with BTC and
the pool prices them at equal targets. If one depegs by `d` on the outside
market, the pool still quotes the old parity: it is arbitrageable.
The arbitrageur dumps the depegged token into it and withdraws the other two until
the pool's marginal price meets the market's. On a constant-product curve, the marginal price of the pair `(i, j)` is `r_i / r_j`:
equilibrium is reached when `r_depegged / r_other = 1 / (1 - d)`, that is when
the three reserves are in the ratio `1/(1-d) : 1 : 1`.

The arbitraged pool is therefore not a state one would draw at random, it is a
FUNCTION of the depeg discount alone. Each test forges exactly this state for a given
discount, then measures whether the pool remains swappable there. What the model
gives, figures verified by the tests:

```
depeg discount   depegged leg   the other two
-------------------------------------------------
0 bps            33.33%         33.33%
1000 bps         35.71%         32.14%
5000 bps         50.00%         25.00%
5566 bps         52.9998%       23.5001%   <- last discount in band
5567 bps         53.0054%       23.4972%   <- first out of band
8000 bps         71.43%         14.29%
```

Two readings to draw. The first: a `10%` depeg discount on a BTC wrapper is already a
considerable market event, and the arbitraged pool settles there at `35.71%`, that is
seventeen points of margin below the ceiling. The bands never hinder nominal
arbitrage. The second: it is ALWAYS the ceiling of the depegged leg that bites first,
never the floor of the other two. The floor would be reached only at `1/(x+2) = 13%`, that is
`x = 5.6923`, that is a depeg discount of `8243` bps, well beyond the point where the
ceiling has already closed the pool.

There is no getter that says "this pool is in band": the loop judges
only the arrival state of a `swap`. The observable is therefore the acceptance
of a PROBE swap, `0.01%` of a reserve, large enough that `amountOut > 0`,
small enough not to shift the ratios (the probe's fees weigh
`5e-7` of the sum). The nominal probe goes from one healthy leg to the other,
so that the depegged leg does not move in absolute value and cannot, by
itself, flip the verdict it measures.

Five tests:

- **`test_FuzzNormalArbitrageKeepsPoolSwappable`**: up to `1000` bps, the
  probe passes, and its `amountOut` is that of the contract's formula.
- **`test_FuzzRealDepegBelowFrontierKeepsPoolSwappable`**: same property
  pushed to `5500` bps, a wrapper that would have lost more than half its
  value. The pool is distorted there (`52.63` / `23.68` / `23.68`) and still
  open.
- **`test_FuzzDepegBeyondFrontierRejectsProbeWithCeilingError`**: from `5600` to
  `8000` bps, the probe is refused, and the test requires the `CeilingTouched` selector
  AND its index argument, which rules out a refusal for a reason foreign
  to the bands.
- **`test_FuzzDepegBeyondFrontierRejectsEvenTheRepairingSwap`**: the trap,
  made executable. This time the probe goes from a healthy leg TO the depegged
  leg: this is the direction of the CORRECTIVE arbitrage, the one that would bring
  the leg back down under its ceiling. It is refused like the others,
  because the guard judges only the arrival state and never cares
  whether that state is BETTER than the previous one. A pool that has left the band
  stops swapping, including on the swap that would repair it; its only
  way out is a deposit or a withdrawal, which do not carry the loop but which,
  being proportional, do not correct the ratio either.
- **`test_BandFrontierSitsExactlyBetween5566And5567Bps`**: the only non-fuzzed
  test in the file, and its role is to be fragile. The frontier is solved
  by hand: the depegged leg is worth `x = 1/(1-d)` when the other two are worth
  `1`, its ratio is `x / (x + 2)`, equating it to the ceiling gives
  `x = 106/47 = 2.25532`, that is `depegBps = 5566.04`. The last WHOLE
  discount in band is therefore `5566` (ratio `52.9998%`, the strict inequality of
  `Pool.sol:152` still holds) and the first out of band `5567` (ratio
  `53.0054%`). This number is a function of the bands, the fees and the arbitrage
  model: if any of the three changes, this test must fail. Its three opening
  assertions (`ceiling == 53`, `floor == 13`, `feeNum == 5`)
  name what has moved, so that the failure says what to recompute instead of
  leaving an orphan magic number.

The interval `]5500, 5600[` is deliberately left aside: very close to the
frontier, the probe itself can flip the ratio, and a fuzz that
crossed the frontier would become ambiguous there. The gap is covered by the
frontier test above, which pins the two whole values that
bracket it.

Two fixture precautions, without which these tests would prove
something other than what they claim. The forging tops the pool's ERC-20 balances
back up: without that, the swap's outgoing transfer would fail for lack of tokens,
for a reason unrelated to the bands. And the complement is transferred
from the test contract rather than minted, `MockWrappedBTC` being capped at
`21 000 000e8` by `ERC20Capped`, a cap already entirely minted by
`PoolTestBase`.

### `Pool.invariant.t.sol`: the handler and its seven invariants

A `PoolHandler` exposes four entry points to the fuzzer (`addLiquidityWrapper`,
`swapWrapper`, `removeLiquidityWrapper`, `addThenRemoveRoundTrip`), each
bounding its arguments and verifying along the way that reserves and ERC-20 balances
move by the same amount. Two properties are asserted in the wrappers
rather than by an `invariant_`, because they concern a DELTA around a
specific call, which the runner never sees:

- **`k` never decreases on a swap.** Measured per pair, `k = reserves[in] *
  reserves[out]`, snapshot before the call, recomputed after, assertion in
  `swapWrapper`. The per-call form is stricter than a Foundry invariant
  (which only checks after each sequence): it catches any individual drop in `k`,
  not only the net drop at the end of the run. Equality
  possible when `amountAfterFee` truncates to zero, but `ZeroOutput` has
  already rejected it at that stage.
- **`mintedShares > 0` on every successful `addLiquidity`.** Assertion on the
  return value in `addLiquidityWrapper`. The `ZeroOutput` guard in the
  `supply != 0` branch of `Pool.addLiquidity` makes the condition unreachable
  through the ABI; the Foundry fuzzer, by chaining swaps and deposits, must
  confirm that no sequence reaches `_mint` with a zero number. The
  sequences that vary `reserves[_anchorIndex]` relative to
  `totalSupply()` are the natural tool, not a hand-written scenario.
The `swapWrapper` deserves a clarification, because a try/catch in a test is
usually a confession. The fuzzer picks `amount` without knowing the bands:
a good share of the draws would legitimately push a leg out of band, and
without a safety net a single one of these swaps would fail the whole run, invariants
included. The `catch` therefore swallows ONLY `FloorTouched` and `CeilingTouched`, the
two only expected reverts of this guard; any other revert is re-emitted as
is, in assembly and without re-encoding, so as never to turn this wrapper
into an empty test that would mask a real bug.

Seven invariants are exposed to the runner: five carry a property of the
protocol, two guard the campaign itself against vacuity.

- **`invariant_reservesNeverExceedBalances`**: the pool's ERC-20 balance always
  covers its reserve, on all three legs.
- **`invariant_reservesTrackBalancesExactly`**: STRONG form of the previous one:
  `reserves(i) + protocolFeesOwed(i) + feesOwed(MANAGER, i)` equals exactly
  `balanceOf(pool)` on each leg. The `<=` says the pool is never
  overdrawn; the equality says where every satoshi went. `swap` moves the
  two cuts from `reserves` to the fee registers without sending anything out of the
  pool, and it is this internal redistribution that the equality pins. The
  burned `MINIMUM_LIQUIDITY` is burned in SHARES, not in basket token, and the
  rent is paid in MRN: neither enters the equality.
- **`invariant_shareValueNeverDecreases`**: the unit value of the shares never
  drops. Stronger than the `k` invariant for a constant-product
  pool: fees and cumulative skew always raise the unit value,
  so the drop in `k` we seek to prevent is itself prevented by the
  monotonicity of the share value. Both are kept for clarity, not
  for redundancy.
- **`invariant_addLiquidityDeliversAllThreeLegs`**: for every successful
  `addLiquidity` observed during the run, each reserve has grown by at least one unit.
  This is `Math.ceilDiv` (`Pool.sol:108`) put under fuzz: never a truncation
  that would deliver `0` to a leg while minting shares. As the property
  concerns a delta, it is the handler that observes it and lowers a flag;
  the invariant merely exposes it.
- **`invariant_bandsAlwaysRespected`**: for each index, the reserve stays
  strictly between `floor %` and `ceiling %` of the sum of the three, in ratios
  and not in absolute values, exactly as in `Pool.sol:151-154`.
- **`invariant_campaignDidSomething`**: vacuity guard, PER-CALL side: past
  a hundred counted wrapper calls, the pool is seeded. The threshold is
  necessary, the runner evaluating each `invariant_` after EACH call: a
  counter asserted without a threshold would bite at the first call, on a state that the campaign
  has not yet had time to produce.
- **`invariant_managerPathWasExercised`**: vacuity guard, PATH side:
  every swap executed during the run was executed under an active manager. The I.6
  harness was widened to the manager path, and without this assertion a
  fixture regression that emptied it again would leave the other invariants
  green on a pool with no manager, hence green for the wrong reason.

These last two assert nothing about the contract, they assert that the
campaign did exercise what it claims to exercise. Distinguishing them from the five
others is the point to hold: a coverage invariant that passes on an empty
campaign is a false green, and the only remedy is to name it as such.

`invariant_bandsAlwaysRespected` needs a word, because it is NOT asserted everywhere. It is
asserted above `MIN_ECONOMIC_RESERVE = 1e8`, one unit of BTC per leg, a threshold
that bounds `addLiquidityWrapper`, `removeLiquidityWrapper` and
`addThenRemoveRoundTrip`. The reason is not a weakness of the contract: on
a dust pool, the indivisible unit of the satoshi weighs as much as the
reserve itself, so that it is integer truncations that set the
ratios and not the curve. And nothing guards these truncations: `addLiquidity` and
`removeLiquidity` are proportional in theory, but neither carries
the band loop, which lives in `swap` alone.

The fact is established, not assumed. Before this bounding, pushed in a one-off diagnostic
to `invariant.runs = 3000` / `invariant.depth = 500`, a long chain
alternating additions and removals, with no swap intervening, made
the invariant fall on `169600 >= 169600`: the sum of the three reserves was
then `3 200` units, or `0.000032` BTC, of which `1 696` on the faulty leg,
which thus touched its ceiling to the unit (`1 696 * 100 = 53 * 3 200`). The
counterexample was arithmetic, not economic: nobody quotes a pool
of three millionths of a BTC, and the arbitrage that straightens the ratios has
no granularity left to operate there. Since the bounding, the same `3000 / 500`
configuration passes, that is one and a half million handler calls without a single
out-of-band ratio. The trace is kept in the file rather than erased:
it says exactly what the invariant asserts, and where it stops.

The accepted residue, I.7 #14: the CAMPAIGN coverage of this invariant on
the band guard of `swap()` is NOT guaranteed at run level. The
EDR fuzzer chooses selectors freely and is not constrained to call
`swapWrapper` on a given run; as soon as `afterInvariant` can fail for
any reason, the counterexample shrinker minimises toward a sequence
without swaps (`add` / `remove` / `round-trip` never increment
`swapsExecuted`) and reports it as a counterexample. An
`assertGt(swapsExecuted, 0)` per run is therefore self-defeating, verified
empirically (the shrunk sequence turned all seven invariants red).
The real guarantee is threefold: `invariant_bandsAlwaysRespected` bites
per call, evaluated after each handler call, and any mutation that
neutralised the band loop of `swap` (verified by mutation
testing) makes it fail; the deterministic test
`test_managerPathIsActiveAndConserves` executes thirty swaps under a
manager and verifies conservation with the fee term; the test
`test_FuzzSwapAboveBandsRevertsWithBandError` pins the rejection of an out-of-band
swap to the unit at the boundary (76,716,541,675 satoshis on
reserves equal to 1 000e8). The campaign invariant is therefore not
a guarantee, it is a probe, and the guarantee comes from the threefold
redundancy above. **Accepted and explained at C4**: a jury opening
the test file sees it in the deviation block at the top of
`PoolInvariantTest` and here.

The file finally carries a targeted, non-fuzzed test: **`test_InsufficientReserveReachedViaForgedState`**.
Seeded through `handler.addLiquidityWrapper`, `vm.store` on the reserves slot
(discovered by reading the public getter and sweeping, not hard-coded) to
set `reserves[0]` to zero, then `pool.swap(0, 1000, 1, 0)` must revert with
`Pool.InsufficientReserve.selector`. The `require`s framing the write
fail cleanly if it did not hit the right slot, which detects a layout shift in OZ
without leaving the regression silent. It is the counterpart promised above
to the guard at `Pool.sol:143`, which the ABI can no longer reach.

### `Auction.security.t.sol`: F1, F2, F3, where time is the attack

The three audit flaws carried by `Auction.sol` are formulated in TIME and
INTERNAL STATE, never in user journey, and this is the only argument that
decides the level. F1 requires running two whole epochs, eight hours
of chain time, between two bids, to make a `pendingEpoch` stale. F3 requires
positioning to the SECOND, on either side of `startOfEpoch(sellingEpoch - 1)
+ auctionWindow`, the frontier shared by `placeBid` and `settle`. F2 is
observable only on a state where `pendingBidder` and `highBidder` DIFFER, a state
that no nominal journey produces. `vm.warp` is the right tool for all three,
and `forge-std` gives in addition the assertion by selector with encoded arguments
(`WindowStillOpen(uint256)`), which a string match would not
replace. The network journey of the auctions, the MRN `approve`, the
`transferFrom`, the reading of events, stays where it was, in
`test/Auction.test.ts`: the folder's usual rule does not move.

Four contracts, four distinct states. `AuctionEarlySettleTest` pins F3:
a `placeBid(minOpeningBid)` followed by a `settle()` in the same transaction, at the
first second of the window, now reverts `WindowStillOpen(closesAt)`
instead of awarding the mandate at the floor price. `AuctionExpiredSettlementTest`
pins F1 and F2 on a slot filled by the reset of `placeBid`: the stale
mandate is abandoned, `pendingBidder` is refunded in full,
`SettlementExpired` is emitted, nothing is burned or streamed as rent.
`AuctionExpiredSettlementIsOneShotTest` carries the accompanying hardening:
when it is `settle()` itself that captures a bid left alive after the epoch
rotation, the capture MUST empty `highBid` and `highBidder`, otherwise a
second `settle()` would recapture the same amount and credit `refunds` once
per call, until draining the contract's MRN. The test phrases it as the
uniqueness of the refund, which is the property, and not as the presence of a line
of code. `AuctionAlreadyNominatedMandateTest` closes the last
trigger: an already-filled mandate, written here by the auction path
itself, refunds instead of reverting, and the incumbent manager
is never overwritten. It is this last assertion that makes
`Pool.ManagerAlreadySet` unreachable from the auction path, which
`test/Auction.invariant.t.sol` relies on.

Each contract follows the same two-step form: a first test that makes the
PRECONDITION explicit (the pending slot is indeed empty, the mandate is indeed already
filled), then the truth tests. Without this first test, the following ones
would stay green by going through the nominal path, hence for the wrong
reason. The fixture is duplicated from `contracts/Auction.t.sol` rather than
inherited, in accordance with the section "Duplication des fixtures" above:
this file must be able to move without moving the functional suite.

### `Pool.security.t.sol`: F5, F6, F7, F8, and the state the ABI cannot reach

Same split, same reason. F5 requires emptying the pool IN THE MIDDLE of a rent
stream and holding the clock to the second to compare a carry-over to the wei:
`PoolRentLeftOverOnEmptyPoolTest` verifies that under `MINIMUM_LIQUIDITY`
the accumulator no longer moves, that the slice goes into `rentLeftOver`, and that
`_accProjected` applies the SAME condition as `_updateRent`, failing which
`claimable()` would promise a rent that the writer path does not credit.

F7 requires a state that the contract makes structurally unreachable through its
own inputs: `managerOf[0]` can NOT be written by `setManager`, whose
guard `_epoch > currentEpoch()` is strict. Only `vm.store` gives access to it,
and `PoolFirstEpochFeeTest` does it as `Pool.feeInForce.t.sol` already does,
by PROBING the first thirty slots in search of the mapping rather than by
hard-coding a number, each visited slot being restored before the next.
A layout shift makes the probe fail instead of leaving the
regression silent. The pinned property is twofold: the sentinel
`type(uint32).max` is indeed set by the constructor, and the manager of
epoch `0` can indeed write their rate, where they used to receive
`FeeAlreadySetThisEpoch` without having done anything.

F8 requires a deposit beyond `2^72 - 1`, out of reach of the 21
million cap of `MockWrappedBTC`: `PoolBootstrapOverflowTest` therefore leaves the basket
and deploys a pool on three tokens WITHOUT a cap, which is exactly the
situation the guard protects against. The seeding branch now returns
`ReserveOverflow`, the same error as the normal branch, where it used to
truncate silently: a caller need not know through which branch they
went.

F6 is the only one of the four that could have lived in TypeScript, and the file
says so. `PoolOwnerEpochBoundTest` verifies that the owner's seeding path is
bounded to `currentEpoch() + 1` (`OwnerEpochTooFar`) without being closed, and that the
auction path remains intact. It stays here to keep the four pool audit
guards in a single file readable in one sitting, which is a reason of
readability and not of capability: might as well write it.

## Deferred (Solidity layer)

Nothing is deferred any more on this layer. The invariant of the auction's MRN pot,
long pending with its blocker written down (`Auction.sol` did not exist, and
its form depended on the confiscation rule and the streaming), is shipped at
I.6 in `test/Auction.invariant.t.sol` under the name `mrnCoversObligations`. The
paragraph is kept rather than erased: it says what the blocker was, and
what lifted it.

## Out of scope (EVM atomicity)
