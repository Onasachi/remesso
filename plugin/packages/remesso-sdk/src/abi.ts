/// The contracts' ABIs, generated from the compiled contracts, and the two
/// standard ones the SDK reads.
import { parseAbi } from "viem";

export { allowanceAbi, executorAbi } from "./generated/abi.js";

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
]);

/// ERC-8004's identity registry: who an agent is, and the wallet it is paid at.
export const registryAbi = parseAbi([
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function ownerOf(uint256 agentId) view returns (address)",
  /// Mints a new id to the caller and sets its agentWallet to the caller.
  "function register(string agentURI) returns (uint256 agentId)",
  /// The token's owner (or an approved operator) rewrites the file.
  "function setAgentURI(uint256 agentId, string newURI)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

/// ERC-8004's reputation registry on Celo (v2.0.0), linked to the identity
/// registry above. Anyone can give feedback; `reputation` reads only what a
/// payment backs.
export const reputationAbi = parseAbi([
  "function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "function revokeFeedback(uint256 agentId, uint64 feedbackIndex)",
  "function readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked) view returns (address[] clients, uint64[] feedbackIndexes, int128[] values, uint8[] valueDecimals, string[] tag1s, string[] tag2s, bool[] revokedStatuses)",
  "function getIdentityRegistry() view returns (address)",
  "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
]);
