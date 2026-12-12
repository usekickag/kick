import type { CatalogModel } from "../../../../packages/core/src/model-catalog.ts";

export function filterModels(models: CatalogModel[], search: string) {
  const terms = search.trim().toLowerCase().split(/\s+/);
  return models.filter(model => {
    const text = (model.label + " " + model.id).toLowerCase();
    return terms.every(term => text.includes(term));
  });
}
