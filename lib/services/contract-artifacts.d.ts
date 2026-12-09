import type { ArtifactRef, ContractArtifactStore } from '../domain/execution-contract.js';
export declare class FileContractArtifactStore implements ContractArtifactStore {
    private readonly root;
    private readonly rootIdentity;
    constructor(rootDir: string);
    private assertRootIdentity;
    private normalize;
    private safe;
    private directory;
    /** Re-check that a directory is still the same real directory inside the artifact root.
     *  A concurrent rename or symlink swap after `directory()` would otherwise let a
     *  write escape the storage root. */
    private assertDirectoryIdentity;
    private bytes;
    private cleanup;
    private save;
    private spill;
    putJson(value: unknown): Promise<ArtifactRef>;
    readJson(ref: ArtifactRef): Promise<unknown>;
    verifyOutput(runId: string, stream: 'stdout' | 'stderr', ref: ArtifactRef): Promise<boolean>;
    readOutput(runId: string, stream: 'stdout' | 'stderr', ref: ArtifactRef): Promise<string>;
    putOutput(runId: string, stream: 'stdout' | 'stderr', input: {
        text: string;
        truncated: boolean;
        spillPath?: string;
    }): Promise<ArtifactRef>;
}
