// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.25;

import {ICctpMessageTransmitter, ICctpTokenMessengerLookup, ICctpTokenMinter} from "../interfaces/ICctpLookup.sol";

/// @title LocalUsdc
/// @notice This chain's native USDC, looked up from CCTP instead of named in the recipe.
///
/// @dev USDC has a different address on every chain, so a recipe that names it has a different drop
///      address on every chain. A recipe that names one fixed USDC instead, `keyUsdc` on `keyDomain`,
///      and resolves it here, carries the same bytes everywhere. On the key's own chain that is the
///      key itself; on any other, CCTP's minter knows which local token is linked to it.
library LocalUsdc {
    /// @notice CCTP links no local token to the key on this chain.
    error NoLocalUsdc();

    function resolve(address tokenMessenger, uint32 keyDomain, address keyUsdc) internal view returns (address usdc) {
        ICctpTokenMessengerLookup messenger = ICctpTokenMessengerLookup(tokenMessenger);
        if (ICctpMessageTransmitter(messenger.localMessageTransmitter()).localDomain() == keyDomain) return keyUsdc;
        usdc = ICctpTokenMinter(messenger.localMinter()).getLocalToken(keyDomain, bytes32(uint256(uint160(keyUsdc))));
        if (usdc == address(0)) revert NoLocalUsdc();
    }
}
