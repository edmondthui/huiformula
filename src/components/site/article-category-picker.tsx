import { INPUT } from "@/components/app/ui";

/**
 * The article Edit form's category field. The page loads WordPress's categories in its own
 * Suspense boundary, so a slow site never holds up the article: until they arrive (or when
 * WordPress doesn't answer) `CategoryFallback` keeps the chosen category in the form.
 */
export function CategorySelect({ categories, categoryId }: { categories: { id: number; name: string }[]; categoryId: number | null }) {
  return (
    <label className="grid gap-1 text-xs font-medium text-fog-400">
      Category
      <select name="categoryId" defaultValue={categoryId === null ? "" : String(categoryId)} className={INPUT}>
        <option value="">WordPress&apos;s default category</option>
        {categories.map((c) => (
          <option key={c.id} value={String(c.id)}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** No picker (yet): the chosen category, if any, is sent back unchanged. */
export function CategoryFallback({ categoryId }: { categoryId: number | null }) {
  return categoryId === null ? null : <input type="hidden" name="categoryId" value={String(categoryId)} />;
}
