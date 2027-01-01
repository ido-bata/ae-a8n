---
name: code-naming
description: 新規コードの実装・追加・変更・命名・リネーム時に使用する。最初から責務と階層と名前を設計し、追加後も既存コード・参照箇所・外部契約に整合させる。文章の推敲には使用しない。
keywords:
  - naming
  - rename
  - identifier
  - naming convention
  - command name
  - flag name
  - function name
  - code organization
  - where to add code
---

# Code Naming

**必要な意味を保つ最小の構造にする。** 名前・階層・型・関数・抽象化は、現在の利用に必要な区別を表すために存在する。同じ意味・責務を重複させず、必要な区別を失わない。短さやファイル数自体を目標にしない。

## 1. 既存構造を優先する

追加・変更・レビュー・リネームでは、[配置契約](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/SKILL.md#2-mandatory-artifact-placement)、実コードの責務、隣接する名前と階層、利用側の参照、言語・framework・外部契約を確認する。

既存の所有者への統合と不要な要素の削除を優先する。既存構造で表せない現在の区別がある場合のみ、新しい名前・階層・抽象化を導入する。将来の可能性や規約を通すことだけを理由に増やさない。

## 2. 名前を評価する

利用箇所に必要な情報だけを残す。domainで定着した略語（DB/API/CLI/UI/ID等）とnamespaceによる短縮を先に評価し、独自略語や安易なハイフン連結を避ける。言語・repositoryの規定形式を維持する。

- **意味・区別**: 動作、役割、domain概念が分かり、同じ利用場面の別対象と誤認しない。
- **重複**: 利用箇所のnamespace、receiver、型、pathで既に明らかな語だけを除く。宣言元のpathが利用箇所でも見えるとは限らない。
- **一貫性・安定性**: 同じ概念には同じ語を使う。case、複数形、略語、suffixを揃え、一時的な手段ではなく維持すべき責務を表す。

短縮によって型・実装元・会話履歴をたどる必要が増えるなら短縮しない。

## 3. 対象別の適用

- **階層**: 類似の兄弟、責務の混在、親子間の反復は統合・再配置を検討する。単子階層は原則畳む。独立した公開境界・配布単位・framework規約が必要な場合のみ残す。entry数は見直しの契機であり、共通の一律上限は設けない。明示された個人・projectの上限には従い、数だけを満たす分割は禁止する。
- **ファイル**: 親pathで分かる語を省いても、隣接要素との区別と利用時の意味を保つ。内部index/barrelは実契約がなければ直接参照に統合する。 `page.tsx`、`route.ts`、`mod.rs` 等の規定名を任意に変更しない。
- **関数・メソッド**: 操作・変換・副作用を表す。receiver等が意味を補う場合は重ねない。曖昧な `process` / `handle` を安易に使わない。
- **型・定数・変数**: 役割と意味上の区別を優先し、`data` / `manager` / `util` / 型名suffixを機械的に削除・禁止しない。
- **action・schema・serialization key**: 外部から参照・保存される名前と内部識別子を区別する。外部契約名の変更は契約変更である。

## 4. 反例

`scripts/check/` と `scripts/check2/` が同じ種類の検査を持つならまず統合する。統合で足りるなら新しい分類を作らない。 `capture2/` や `part01/` のような連番で任意の分割を区別しない。正式なバージョンや外部契約上の識別子など、数値に必要な意味がある名前とは区別する。

```ts
// namespaceが見える場合
background.toGridStyle(input);
// 直接importする場合
backgroundToGridStyle(input);
```

`createUser` を `create` にすると他の生成処理と区別できなくなる場合がある。短縮しない方が正しい場合を検討する。

## 5. 変更と完了条件

変更する名前と実参照を調べ、今回生じる不整合を同じ変更で解消する。無関係な一括短縮はしない。symbol-aware renameを優先し、曖昧な文字列置換を避ける。path変更ではimport、filesystemの大文字小文字、build設定を確認する。型・schema・test・fixture・doc・生成元を整合させる。文字列検索は探索と残存確認に使い、参照網羅の唯一の根拠にしない。

公開API、永続化key、DB、event、外部連携の名前は原則維持する。必要な変更は利用者と既存データへの影響を調べ、移行・alias・codec等で互換性を扱う。内部識別子とwire nameを一緒に変更しない。例外は実在する契約と必要な範囲に限る。

完了条件は以下の全て。

- 新規と既存の責務・名前・階層が整合し、不要な兄弟・抽象化・規約回避の構造を増やしていない。
- 利用箇所で必要な区別を保ち、参照の不整合・取り残しがない。
- 外部・永続化契約を維持したか、変更と移行が明示されている。
- 変更規模に応じてprojectのformatter / typecheck / lint / test / contract検証を選び、証拠と利用箇所での改善を確認した。

機械検査の適合をSkill全体の適合とみなさない。改善を説明できない変更は行わない。報告は主要変更、互換性、検証に絞る。

## 補助資料

言語・frameworkの規約はprojectの採用規約を優先する。
- [Google TypeScript Style Guide — Naming](https://google.github.io/styleguide/tsguide.html#naming)
- [Google Go Style — Naming](https://google.github.io/styleguide/go/decisions.html#naming)
- [Rust API Guidelines — Naming](https://rust-lang.github.io/api-guidelines/naming.html)
