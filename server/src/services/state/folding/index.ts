export {
  foldHistoricalSnapshots,
  type FoldedHistoricalStoryState,
  type FoldedPendingInformationItem,
  type FoldedScopedSecretItem,
  type HistoricalFieldDisposition,
} from "./domain/HistoricalStateFoldPolicy";
export {
  loadFoldedHistoricalState,
  type LoadFoldedHistoricalStateInput,
} from "./infrastructure/HistoricalStateFoldLoader";
