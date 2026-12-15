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

describe("pageKind edge cases", () => {
  const site = "https://shop.example/";
  it.each([
    ["https://shop.example/collections/news/products/x", "product"],
    ["https://shop.example/collections/blog", "collection"],
    ["https://shop.example/blog/page/2", "collection"],
    ["https://shop.example/blog/tag/x", "collection"],
    ["https://shop.example/blog/category/x", "collection"],
    ["https://shop.example/blogs/news/tagged/x", "collection"],
    ["https://shop.example/2024/", "collection"],
    ["https://shop.example/2024/05/", "collection"],
  ])("%s -> %s", (url, kind) => expect(pageKind(url, site)).toBe(kind));
  it("unparseable or relative URLs are other", () => {
    expect(pageKind("/blog/x", site)).toBe("other");
    expect(pageKind("not a url", site)).toBe("other");
  });
  it("is relative to the site's base path (GitHub project pages)", () => {
    const gh = "https://user.github.io/repo/";
    expect(pageKind("https://user.github.io/repo/", gh)).toBe("home");
    expect(pageKind("https://user.github.io/repo/blog/x", gh)).toBe("article");
    expect(pageKind("https://user.github.io/other/blog/x", gh)).toBe("other");
  });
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
