// Rules apply to the catalog at request time. Upstream files are not modified.
export const RULES = {
  disableResponsesLite: true,

  // Raise matching gpt- windows only when the catalog confirms enough capacity.
  contextWindowRules: {
    enabled: true,
    sourceWindow: 272000,
    targetWindow: 300000,
  },

  // Optional patch applied to each model. Nested objects merge; arrays replace.
  allModels: {},

  models: {},

  // Optional exact-version rules, applied after the common rules.
  // "0.162.1": { allModels: {}, models: { "model-slug": { field: value } } }
  versions: {},

  // Optional per-client source override. Takes precedence over CATALOG_REF.
  // "0.163.0": "rust-v0.163.0-alpha.1"
  versionRefs: {},
};
