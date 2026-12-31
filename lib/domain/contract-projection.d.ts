import type { ContractIndex, ContractEvent } from './execution-contract.js';
export declare function emptyContractIndex(): ContractIndex;
export declare function applyContractEvent(index: ContractIndex, event: ContractEvent, historicalDebit?: boolean): ContractIndex;
