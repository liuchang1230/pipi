// linkIconName —— 文件链接的类型图标判定。
import { describe, expect, it } from "vitest";
import { linkIconName } from "../link-icon";

describe("linkIconName", () => {
  it("外链 / 锚点 / 空值不加图标", () => {
    expect(linkIconName("https://github.com/a/b")).toBeNull();
    expect(linkIconName("mailto:a@b.c")).toBeNull();
    expect(linkIconName("data:image/png;base64,xx")).toBeNull();
    expect(linkIconName("#section")).toBeNull();
    expect(linkIconName(undefined)).toBeNull();
    expect(linkIconName("")).toBeNull();
  });

  it("按扩展名分类：图片 / 文档 / 代码 / 兕底", () => {
    expect(linkIconName("src/demo.png")).toBe("image");
    expect(linkIconName("/data/p/图1.JPG")).toBe("image");
    expect(linkIconName("README.md")).toBe("file-text");
    expect(linkIconName("docs/说明.pdf")).toBe("file-text");
    expect(linkIconName("src/main.py")).toBe("file-code");
    expect(linkIconName("configs/app.yaml")).toBe("file-code");
    expect(linkIconName("run.sh")).toBe("file-code");
    expect(linkIconName("assets/unknown.xyz")).toBe("file");
    expect(linkIconName("no-ext")).toBe("file");
  });

  it("query/hash 不参与扩展名判断；目录链接给 file", () => {
    expect(linkIconName("a/b.md?v=1#top")).toBe("file-text");
    expect(linkIconName("src/dir/")).toBe("file");
  });
});
