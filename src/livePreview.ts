export type AutoPreviewState =
  | "waiting"
  | "building"
  | "stale"
  | "mainRequired"
  | "trustRequired"
  | "packagesRequired"
  | "failed";
