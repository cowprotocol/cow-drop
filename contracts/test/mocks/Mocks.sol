// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {IConditionalOrder} from "cow-shed/IConditionalOrder.sol";

import {IBungeeExecutor} from "src/interfaces/IBungeeExecutor.sol";

/// @dev Records who called it, so tests can prove a call ran *as the shed*.
contract Recorder {
    address public lastCaller;
    uint256 public pings;
    uint256 public lastValue;

    function ping() external payable {
        lastCaller = msg.sender;
        pings++;
        lastValue = msg.value;
    }
}

contract MockERC20 {
    string public name = "Mock";
    uint8 public decimals = 18;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    /// @dev Counted so a test can tell a skipped approval from a repeated one. The end state is the
    ///      same either way, so the count is the only way to observe the conditional steps.
    mapping(address => uint256) public approveCalls;

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        approveCalls[msg.sender] += 1;
        return true;
    }

    function transfer(address to, uint256 amount) public virtual returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev Just enough GPv2Settlement to observe pre-signatures.
contract MockSettlement {
    // `ISettlementLike.domainSeparator()` is the ABI this mock exists to imitate, so the lowercase name
    // is load-bearing: SCREAMING_SNAKE_CASE would rename the getter's selector and `CowOrder.uidOf`
    // would stop finding it.
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    bytes32 public immutable domainSeparator;

    mapping(bytes32 => bool) internal signed;
    mapping(bytes32 => address) public signerOf;

    constructor(bytes32 domainSeparator_) {
        domainSeparator = domainSeparator_;
    }

    function setPreSignature(bytes calldata orderUid, bool signed_) external {
        signed[keccak256(orderUid)] = signed_;
        signerOf[keccak256(orderUid)] = msg.sender;
    }

    function preSignature(bytes calldata orderUid) external view returns (uint256) {
        return signed[keccak256(orderUid)] ? type(uint256).max : 0;
    }
}

/// @dev Just enough ComposableCoW to observe conditional-order registration.
contract MockComposableCow {
    // Same as `MockSettlement` above: `IComposableCowLike.domainSeparator()` is the ABI being imitated,
    // so the getter's name cannot be changed to satisfy the lint.
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    bytes32 public immutable domainSeparator;

    mapping(address => mapping(bytes32 => bool)) public singleOrders;
    mapping(address => mapping(bytes32 => bytes32)) public cabinet;

    address public lastValueFactory;
    bool public lastDispatch;
    uint256 public createCount;

    constructor(bytes32 domainSeparator_) {
        domainSeparator = domainSeparator_;
    }

    function create(IConditionalOrder.ConditionalOrderParams calldata params, bool dispatch) public {
        singleOrders[msg.sender][keccak256(abi.encode(params))] = true;
        lastDispatch = dispatch;
        createCount++;
    }

    function createWithContext(
        IConditionalOrder.ConditionalOrderParams calldata params,
        address valueFactory,
        bytes calldata,
        bool dispatch
    ) external {
        create(params, dispatch);
        lastValueFactory = valueFactory;
        // Mirrors the real contract seeding the cabinet from the value factory; the only factory
        // this project uses returns block.timestamp.
        cabinet[msg.sender][keccak256(abi.encode(params))] = bytes32(block.timestamp);
    }
}

contract MockWrappedNative {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }
}

/// @dev A wrapper that is also a full ERC20, for steps that go on to trade what they wrapped.
contract MockWrappedERC20 is MockERC20 {
    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }
}

/// @dev CoW's ETH Flow, as `ConvertSteps` uses it: the one function naming this chain's wrapper.
///
///      Immutable rather than stored, so `vm.etch`ing this runtime code at ETH Flow's real address
///      carries the answer with it — storage would not survive the etch.
contract MockEthFlow {
    address private immutable WRAPPED;

    constructor(address wrapped) {
        WRAPPED = wrapped;
    }

    function wrappedNativeToken() external view returns (address) {
        return WRAPPED;
    }
}

/// @dev A Chainlink-style feed, enough for `Oracle` and for guard reads.
contract MockPriceFeed {
    uint8 public decimals;
    int256 public answer;
    uint256 public updatedAt;

    constructor(uint8 decimals_, int256 answer_) {
        decimals = decimals_;
        answer = answer_;
        updatedAt = block.timestamp;
    }

    function set(int256 answer_, uint256 updatedAt_) external {
        answer = answer_;
        updatedAt = updatedAt_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

/// @dev A contract with a single-word getter and one that reverts, for the generic guard.
contract MockReadable {
    uint256 public value;

    constructor(uint256 value_) {
        value = value_;
    }

    function boom() external pure returns (uint256) {
        revert("nope");
    }
}

/// @dev The destination side of a bridge, reduced to the one property the receivers are built on:
///      the tokens move and the payload is delivered **in the same transaction**. A mock that
///      transferred in a separate call would quietly make every "reverting is safe" claim untestable.
contract MockBungeeRouter {
    /// @dev Deliberately not `IBungeeExecutor`-shaped itself. This is the relayer, not the receiver;
    ///      it holds the tokens beforehand the way a real one holds its inventory.
    function deliver(address receiver, address[] memory tokens, uint256[] memory amounts, bytes memory payload)
        external
        payable
    {
        for (uint256 i; i < tokens.length; ++i) {
            if (tokens[i] == address(0) || tokens[i] == 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE) continue;
            // forge-lint: disable-next-line(erc20-unchecked-transfer)
            MockERC20(tokens[i]).transfer(receiver, amounts[i]);
        }

        IBungeeExecutor(receiver).executeData{value: msg.value}(keccak256("request"), amounts, tokens, payload);
    }
}

/// @dev Rejects native transfers, for the refund path that has nowhere to send them.
contract MockRejectsNative {
    receive() external payable {
        revert("no");
    }
}

/// @dev A token whose `transfer` calls back into the receiver, to prove the delivery cannot be
///      re-entered part-way through forwarding — the one moment a pass-through actually holds funds.
///
///      The reentry is swallowed rather than bubbled, so the test observes the guard doing its job
///      instead of the whole delivery reverting for a second reason.
contract MockReentrantERC20 is MockERC20 {
    address public receiver;
    bytes public payload;
    bool public reentryReverted;
    bool private attacking;

    function arm(address receiver_, bytes memory payload_) external {
        receiver = receiver_;
        payload = payload_;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (receiver != address(0) && !attacking) {
            attacking = true;
            address[] memory tokens = new address[](1);
            tokens[0] = address(this);
            uint256[] memory amounts = new uint256[](1);
            amounts[0] = amount;
            try IBungeeExecutor(receiver).executeData(keccak256("reentry"), amounts, tokens, payload) {
                reentryReverted = false;
            } catch {
                reentryReverted = true;
            }
            attacking = false;
        }

        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Two calls in one transaction, the way a settlement runs a pre-hook and then checks a signature.
///
/// @dev The handlers only accept an order in the transaction its recipe ran in, and they know through
///      transient storage. A test that activates in one call and verifies in the next proves nothing:
///      under `forge test --isolate` each is its own transaction and the mark is gone, exactly as it
///      would be on chain.
contract SameTransaction {
    /// @param tolerate Swallow a revert of the first call, as CoW's hooks trampoline does.
    /// @return What the second call returned. Its revert is bubbled.
    function run(address firstTarget, bytes calldata first, bool tolerate, address secondTarget, bytes calldata second)
        external
        returns (bytes memory)
    {
        (bool ok, bytes memory data) = firstTarget.call(first);
        if (!ok && !tolerate) _bubble(data);

        (ok, data) = secondTarget.staticcall(second);
        if (!ok) _bubble(data);
        return data;
    }

    function _bubble(bytes memory data) private pure {
        assembly ("memory-safe") {
            revert(add(data, 0x20), mload(data))
        }
    }
}

interface IMockPullable {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @dev Across's `SpokePool`, reduced to pulling the deposit and remembering its terms.
contract MockSpokePool {
    address public depositor;
    address public recipient;
    address public inputToken;
    address public outputToken;
    uint256 public inputAmount;
    uint256 public outputAmount;
    uint256 public destinationChainId;
    uint32 public fillDeadlineOffset;

    function depositV3Now(
        address depositor_,
        address recipient_,
        address inputToken_,
        address outputToken_,
        uint256 inputAmount_,
        uint256 outputAmount_,
        uint256 destinationChainId_,
        address,
        uint32 fillDeadlineOffset_,
        uint32,
        bytes calldata
    ) external payable {
        IMockPullable(inputToken_).transferFrom(msg.sender, address(this), inputAmount_);
        depositor = depositor_;
        recipient = recipient_;
        inputToken = inputToken_;
        outputToken = outputToken_;
        inputAmount = inputAmount_;
        outputAmount = outputAmount_;
        destinationChainId = destinationChainId_;
        fillDeadlineOffset = fillDeadlineOffset_;
    }
}

/// @dev CCTP v2's `TokenMessengerV2`, reduced to pulling the burn and remembering its terms.
contract MockTokenMessenger {
    uint256 public amount;
    uint32 public destinationDomain;
    bytes32 public mintRecipient;
    uint256 public maxFee;
    uint32 public minFinalityThreshold;
    bytes public hookData;

    function depositForBurnWithHook(
        uint256 amount_,
        uint32 destinationDomain_,
        bytes32 mintRecipient_,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee_,
        uint32 minFinalityThreshold_,
        bytes calldata hookData_
    ) external {
        hookData = hookData_;
        depositForBurn(
            amount_, destinationDomain_, mintRecipient_, burnToken, destinationCaller, maxFee_, minFinalityThreshold_
        );
    }

    function depositForBurn(
        uint256 amount_,
        uint32 destinationDomain_,
        bytes32 mintRecipient_,
        address burnToken,
        bytes32,
        uint256 maxFee_,
        uint32 minFinalityThreshold_
    ) public {
        IMockPullable(burnToken).transferFrom(msg.sender, address(this), amount_);
        amount = amount_;
        destinationDomain = destinationDomain_;
        mintRecipient = mintRecipient_;
        maxFee = maxFee_;
        minFinalityThreshold = minFinalityThreshold_;
    }
}

/// @dev `MockTokenMessenger` that is also its own minter and message transmitter, for `LocalUsdc`.
contract MockCctp is MockTokenMessenger {
    uint32 public localDomain;
    mapping(uint32 => mapping(bytes32 => address)) internal linked;

    constructor(uint32 localDomain_) {
        localDomain = localDomain_;
    }

    function link(uint32 remoteDomain, address remoteToken, address localToken) external {
        linked[remoteDomain][bytes32(uint256(uint160(remoteToken)))] = localToken;
    }

    function localMinter() external view returns (address) {
        return address(this);
    }

    function localMessageTransmitter() external view returns (address) {
        return address(this);
    }

    function getLocalToken(uint32 remoteDomain, bytes32 remoteToken) external view returns (address) {
        return linked[remoteDomain][remoteToken];
    }
}
