import { describe, expect, it } from "vitest";
import { BLOG_LIKE_SQL, IMPROVABLE, isBlogLikePath, pageKind, samePageKey, slugKey } from "@/lib/topics/page-kind";

describe("pageKind", () => {
  const site = "https://shop.example/";
  it.each([
    ["https://shop.example/", "home"],
    ["https://shop.example/blog/cold-brew-guide", "article"],
    ["https://shop.example/blogs/news/cold-brew-guide", "article"],
    ["https://shop.example/2024/05/cold-brew", "article"],
    ["https://shop.example/news/launch", "article"],
    ["https://shop.example/pages/about", "page"],
    ["https://shop.example/products/cold-brew-kit", "product"],
    ["https://shop.example/collections/coffee", "collection"],
    ["https://shop.example/product-category/coffee", "collection"],
    ["https://shop.example/category/guides", "collection"],
    ["https://shop.example/about-us", "page"],
    ["https://shop.example/cart", "other"],
    ["https://shop.example/blog", "collection"],
    ["https://shop.example/blogs/news", "collection"],
  ])("%s -> %s", (url, kind) => expect(pageKind(url, site)).toBe(kind));
});

it("isBlogLikePath matches /blogs/ and dated paths", () => {
  expect(isBlogLikePath("/blogs/news/x")).toBe(true);
  expect(isBlogLikePath("/2023/01/x")).toBe(true);
  expect(isBlogLikePath("/products/x")).toBe(false);
});

it("BLOG_LIKE_SQL names /blogs/", () => {
  expect(BLOG_LIKE_SQL).toContain("blogs");
});

it("IMPROVABLE is article and page", () => {
  expect([...IMPROVABLE]).toEqual(["article", "page"]);
});

it("samePageKey ignores scheme, www, trailing slash, query and hash", () => {
  expect(samePageKey("http://www.Shop.example/Blog/x/?utm=1#a")).toBe(samePageKey("https://shop.example/Blog/x"));
});

it("slugKey turns the last segment into a query key", () => {
  expect(slugKey("https://shop.example/blog/how-long-does-cold-brew-last/")).toBe("how long does cold brew last");
  expect(slugKey("https://shop.example/")).toBe("");
});
