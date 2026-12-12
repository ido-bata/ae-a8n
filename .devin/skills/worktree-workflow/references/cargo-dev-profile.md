# Cargo dev profile の debug info 削減

worktree 数に比例して `target/` が増大する問題への生成量削減策。cleanup ではなく artifact production 自体を減らす。採用は計測してから判断し、debugger の実利用と相談する。

## 適用条件

- project MSRV が string debug level をサポートする(Cargo の `debug = "line-tables-only"` は比較的新しい toolchain が必要)
- 通常開発で full debugger の variable 情報を必要としない。必要な場合も escape hatch で opt-in できる
- dependency の debug info を常時必要とする project では適用しない

## 契約となる shape

```toml
[profile.dev]
debug = "line-tables-only"

[profile.dev.package."*"]
debug = false

[profile.debugging]
inherits = "dev"
debug = true

[profile.debugging.package."*"]
debug = true
```

- 通常 dev では workspace member を backtrace に必要な line info へ抑え、dependency の debug info を生成しない
- `debugging` は `dev` を `inherits` するため `package."*".debug = false` も引き継がれる。escape hatch で依存先の debug info も必要なら `[profile.debugging.package."*"] debug = true` を必ず併記する。これを省くと `--profile debugging` でも依存先が debug 不能のままになる(rebuildup/res#151 の実例)
- full debugger session は `cargo build --profile debugging` へ opt-in する

## 計測証跡

rebuildup/res#148(WSL, cold build): target 356MiB → 208MiB(-42%)、build 14.6s → 8.3s。dependency 数の多い project ではさらに効く。

## 検証

適用後は `cargo build` / `cargo test` / clippy が通ること、`cargo build --profile debugging` で依存先を含む debug info が生成されることを確認する。
