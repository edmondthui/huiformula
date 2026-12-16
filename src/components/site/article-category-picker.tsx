import { INPUT } from "@/components/app/ui";
import { articlePageCopy } from "@/lib/articles/copy";

/**
 * The article Edit form's category field (a blog on Shopify). The page loads the site's categories
 * in its own Suspense boundary, so a slow site never holds up the article: until they arrive (or
 * when the site doesn't answer) `CategoryFallback` keeps the chosen category in the form.
 */
export function CategorySelect({
  categories,
  categoryId,
  platform = "wordpress",
}: {
  categories: { id: number; name: string }[];
  categoryId: number | null;
  platform?: "wordpress" | "shopify" | "manual";
}) {
  const copy = articlePageCopy(platform);
  return (
    <label className="grid gap-1 text-xs font-medium text-fog-400">
      {copy.pickerLabel}
      <select name="categoryId" defaultValue={categoryId === null ? "" : String(categoryId)} className={INPUT}>
        <option value="">{copy.pickerDefault}</option>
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
