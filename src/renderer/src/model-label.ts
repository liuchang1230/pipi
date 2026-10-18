/** Prefer the actual model ID; legacy display aliases can be stale or duplicated. */
export function modelLabel(model: { id?: string; name?: string }): string {
  const id = model.id?.trim();
  const name = model.name?.trim();
  if (!id) return name || "模型";
  return id;
}

export function modelTooltip(model: { id?: string; name?: string; provider?: string }): string {
  const identity = [model.provider, model.id].filter(Boolean).join("/");
  return `${modelLabel(model)}${identity ? `\n实际模型：${identity}` : ""}`;
}
