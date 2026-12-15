# React repair plan

Use one section per root cause. Merge findings only when ownership and
verification coincide. Write a standalone plan for the selected changes.

## Scope and evidence

- Identify the baseline revision, host, interaction and affected files.
- Record the scanner version, actual analyzed files, rule and skipped checks.
  Label findings made outside the scan.
- Cite the current owner and caller by path and line. Describe the trigger,
  observed consequence, frequency, confidence and relevant counterexample.

## Target and steps

1. State the expected behavior, affected state and exact regression check
   that fails before the repair.
2. Describe the smallest change at the owning boundary with an existing
   project exemplar. Explain the rule guidance and local tradeoffs.
3. Name the co-located test or appropriate existing browser path, preserved
   public contracts and explicit exclusions. Keep the test out of vendored
   component directories.

## Verification and recovery

List actual commands, expected assertions and the user path to repeat.
Re-run the same scoped scan and explain remaining diagnostics. For performance
work specify the workload, host, measured baseline and comparison method.
Include relevant localization, static-export and platform checks. Identify
what to revert if behavior regresses and what must be rechecked if the
source changed since the audit.
