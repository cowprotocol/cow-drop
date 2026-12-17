// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

/// @notice The parts of CCTP v2 that say which USDC is local to this chain.
/// @dev Kept out of `ICctpTokenMessengerV2` so the deployed `BridgeSteps` compiles exactly as before.
interface ICctpTokenMessengerLookup {
    function localMinter() external view returns (address);

    function localMessageTransmitter() external view returns (address);
}

interface ICctpTokenMinter {
    /// @notice The local token linked to `remoteToken` on `remoteDomain`, or zero.
    function getLocalToken(uint32 remoteDomain, bytes32 remoteToken) external view returns (address);
}

interface ICctpMessageTransmitter {
    function localDomain() external view returns (uint32);
}
