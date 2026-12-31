/**
 * Effect evaluation for PowerShell (`pwsh`) commands.
 *
 * The POSIX shell reader cannot classify PowerShell cmdlets (`Set-Content`), call-operator
 * invocations (`& python -c …`) or here-strings (`@'…'@ | python -`). This module reads the
 * command structurally enough to answer the same question as `evaluateShellCommand`:
 * does this command mutate a protected path or run a mutating git operation?
 *
 * Unknown mutating cmdlets fail closed; read-only cmdlets (`Get-*`, `Select-*`, `Test-Path`,
 * `Write-Host`, `Set-Location`) stay allowed so read-only investigation keeps working.
 */
import { type ShellGuardPolicy, type ShellGuardVerdict } from './command-effect.js';
export declare function evaluatePowerShellCommand(command: string, policy: ShellGuardPolicy): ShellGuardVerdict;
export declare function powerShellSkipsGitHooks(command: string): boolean;
