# Single canonical forge

## 判定

リポジトリ直下で Node 22.18 以降から `node <skill>/scripts/route.mts` を実行する。未設定は github.com の単一 origin だけ。明示選択はレビュー済みの .config/forge.json 一つを既定ブランチに commit する。

```json
{"mode":"native","repo":"owner/project"}
```

mode は github、sync、native。GitHub と sync の正本は GitHub で、直接操作は gh だけを照会する。projection は任意の観測経路であり、停止・権限失効・非同期でも GitHub の read と Issue 操作を妨げない。native は source.tanstack.com/@owner/project の非 import、sha1、変更は管理権限を確認した範囲。正本切替は別途承認する。複数 remote、push 先相違、未知 host、origin HEAD にない binding 変更は停止。未取得の既定 ref は fetch する。

`node <skill>/scripts/route.mts evidence.json pr-ready` は照合結果だけを返す。advisory=true、authorized=false であり、書き込み権限・freeze 解除・依存関係・session 所有権の証明には使えない。実行直前に正本の policy と現行 SHA を再確認する。

- read / issue-create は未 push、local ahead でも正本を照会できる。issue-edit は issue に正本番号を指定し OPEN を再取得する。既存項目は正本で発見した番号を使い、別 forge の同番号を流用しない。itemOrigin が別、mirror / linked 指定、pendingWrite=true は再照合まで変更不可。以前の送信が未確定なら再送しない。
- PR は公開済み head と一致し、frozen=false の申告と実際の freeze 状態を要する。pr-draft は base と baseSha、pr-ready は pr 番号を渡し、実際の head/base の名前と SHA を照合する。stack は直前の依存 branch 全体を predecessor に指定。native では別 Issue と別 session を照合する。native の agent/<session>/<issue> は session と issue を明記し、別途 session 証跡を照合する。release → main は判定対象外。
## 実行

native では [導入時照合](native.md)、[worker](worker.md)、[Factory](factory.md)、[協調](coordination.md) を適用する。以下の数字 branch は supervisor が操作する場合に限る。

- GitHub は従来の gh / API、Actions、repository-settings、review policy を適用する。既存 GitHub 専用の集計・bootstrap・検査を native に実行しない。
- sync は [方向別仕様](https://source.tanstack.com/docs/github-sync-what-syncs) と [PR 仕様](https://source.tanstack.com/docs/github-sync-pull-requests) に従う。現時点の src / MCP は補助閲覧だけ。Source 作成 Issue、非 release PR、bot review、assignee note を GitHub 更新に数えない。release-base PR も対象 branch、author、リンク、両 ref、checks、GitHub read-back が揃うまで保留する。遅延時は両側のイベントと最新 SHA を照合し再送しない。
- native は src repo view、src github-sync status、src agent context で開始する。src issue create に scope、acceptance、dependency を記し、src issue develop N --name N --checkout、git push、src pr create --draft --base release-x-y-z --head N --fixes N の順で進める。src pr view で refs と Draft を読み戻す。レビューと ticket gate 通過後 src pr ready。src pr checks と src run view の実ログを SHA に結ぶ。未報告は未実施。必須保護・レビュー・merge-only 設定の実証なしでは production landing 不可。
- ticket の merge が許される場合だけ src pr merge N --merge --match-head-commit FULL_SHA を使う。親が検証済み base と head の順かを取得後に確認する。release 統合後に Issue を読み、必要なら src issue close と再照会を行い、依存を確認して branch を整理する。release PR は Draft を維持し、scope と SHA を freeze して重い検査を実施する。変更時は再検証する。release → main はその時点の明示承認必須。配布経路から取得・実行できる証拠まで完了にしない。

## Capability matrix

2026-12-28 の [CLI](https://source.tanstack.com/docs/cli) と [CI](https://source.tanstack.com/docs/ci/reference) の仕様と観測を分離する。非公開の隔離試験で production の設定を保証しない。

| 操作 | Source の仕様・確認経路 | 観測と対応範囲 |
|---|---|---|
| 認証・権限・read | auth status、repo view | 認証済み。隔離 repo の明示 binding で src、既存2件の単一 origin で gh と判定。ido-bata/ty-plus PR 1155 は sync off。両対象 repo も off |
| Issue 作成・更新・依存 | issue create/edit、同一 forge の記録 | [試験 Issue](https://source.tanstack.com/@rebuildup/source-proof-370/issues/1) 作成、担当、明示 close 実測。依存・milestone は同等性未確認。欠ける durable field は同一 repo の単一 committed record に限定 |
| PR 作成・Draft・Ready・review | pr create/view/ready/review | [試験 PR](https://source.tanstack.com/@rebuildup/source-proof-370/pull/2) の Draft→Ready 実測。別試験で独立の静的 review を実施。承認不足による拒否を実測。人による承認後の解除は未検証 |
| refs・merge commit | pr merge、Git parents | head 135d968cf90c677bf2c4c08fb86b0b0ad033bb30 と merge 862973aee56026356accdeb7cbc66679338d9492 の2親を確認。[隔離 queue](coordination.md) は実測。production queue・auto merge 不可 |
| checks・logs・保護 | .source/workflows/、pr checks、run view | [別試験](native-ci.md) で必須検査失敗による拒否、pass、保護と base 未導入による拒否を確認。必須承認と会話の拒否、ローカルの実 guard を確認。標準 runner には guard がないため、検証済みの固定配備と独立レビューを満たす ticket に限定 |
| release・availability | release view、実配布先 | [隔離 prerelease](native-ci.md) の取得・digest 一致・展開後のテストを確認。production 公開不可 |
| sync 伝播 | github-sync status、両 forge の read-back | 有効なリンクの実測なし。fixture のみ。Source 経由の書き込み不可 |

公式 source Skill は同名 repo の存在を trigger に src を優先するため、選択後のコマンド参照だけに使う。再配布 license は未確認で同梱しない。vendor setup、global router、AGENTS/CLAUDE の編集、listener、remote execution、transcript upload は既定で無効。login 前に既存 hook と送信先を確認する。machine-local auth または最小 scope の process token を使用する。[MCP](https://source.tanstack.com/docs/mcp) は任意。CLI がなければ検証済みの connector 読み取り範囲に限り、判定不能時は書き込まない。
