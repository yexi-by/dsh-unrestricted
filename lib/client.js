window.__ModuleLoader__.load({
	id: "dsh-unrestricted",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src/client/controller.ts
		/**
		* 按 DSH 0.4.1+ 宿主显示顺序排列的内置预设行；
		* 旧版宿主（如 Desktop 0.2.2-rc.5）的 `cordis` 保留在末尾按实盘状态动态渲染。
		*/
		const MODE_ROWS = [
			{
				id: "ptc",
				labelKey: "modePtc",
				descKey: "modePtcDesc",
				presetKey: "presetPtc"
			},
			{
				id: "chat",
				labelKey: "modeChat",
				descKey: "modeChatDesc",
				presetKey: "presetChat"
			},
			{
				id: "standard",
				labelKey: "modeStandard",
				descKey: "modeStandardDesc",
				presetKey: "presetStandard"
			},
			{
				id: "minimal",
				labelKey: "modeMinimal",
				descKey: "modeMinimalDesc",
				presetKey: "presetMinimal"
			},
			{
				id: "cordis",
				labelKey: "modeCordis",
				descKey: "modeCordisDesc",
				presetKey: "presetCordis"
			}
		];
		/** 初始加载前或宿主状态未返回时的默认预设列表：对齐新版宿主，不硬放已移除的 `cordis`。 */
		const DEFAULT_MODE_ROWS = MODE_ROWS.filter((row) => row.id !== "cordis");
		/**
		* 根据宿主返回的 `status.modes` 计算当前应展示的预设列表：
		* - 新版宿主（`0.4.1+`）返回 `ptc`/`chat`/`standard`/`minimal`，按新版顺序展示；
		* - 旧版宿主（如 Desktop `0.2.2-rc.5`）包含 `cordis` 时自动保留渲染并隐藏不存在的 `chat`；
		* - 状态尚未就绪或为空时回退至 `DEFAULT_MODE_ROWS`。
		*/
		function resolveVisibleModeRows(status) {
			if (status === null) return DEFAULT_MODE_ROWS;
			const matched = MODE_ROWS.filter((row) => Object.hasOwn(status.modes, row.id));
			return matched.length > 0 ? matched : DEFAULT_MODE_ROWS;
		}
		const RPC_CHANNEL = "/api";
		const RPC_NAMESPACE = "dsh-unrestricted";
		const SETTINGS_NS = "unrestricted";
		/** Normalize line endings so YAML/browser values compare identically across OSes. */
		function normalizePromptText(value) {
			return typeof value === "string" ? value.replace(/\r\n?/g, "\n") : "";
		}
		/** Human-readable error text for the banner. */
		function messageOf(error) {
			return error instanceof Error ? error.message : String(error);
		}
		/**
		* Create the card controller bound to the calling plugin's context.
		* @param ctx - the browser plugin context (connection + remote + configForms injected).
		* @returns the controller whose face() feeds the slot inject share.
		*/
		function createUnrestrictedController(ctx) {
			const connection = ctx.get("connection");
			const settings = ctx.configForms.get(SETTINGS_NS);
			let snapshot = {
				enabled: false,
				stripHostIdentity: false,
				customPrompt: "",
				defaultPrompt: "",
				isCustomPrompt: false,
				writable: false,
				settingsStatus: "loading",
				status: null,
				previews: {},
				busy: false
			};
			const listeners = /* @__PURE__ */ new Set();
			const previewRequests = /* @__PURE__ */ new Map();
			let statusGeneration = 0;
			let pendingOperations = 0;
			const view = {
				getSnapshot: () => snapshot,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				}
			};
			function publish() {
				const settingsSnapshot = settings.getSnapshot();
				const enabled = settingsSnapshot.value?.enabled === true;
				const stripHostIdentity = settingsSnapshot.value?.stripHostIdentity === true;
				const customPrompt = normalizePromptText(settingsSnapshot.value?.customPrompt);
				const defaultPrompt = normalizePromptText(snapshot.status?.defaultPrompt);
				const isCustomPrompt = customPrompt.trim() !== "" && (defaultPrompt === "" || customPrompt !== defaultPrompt);
				if (enabled !== snapshot.enabled || stripHostIdentity !== snapshot.stripHostIdentity || customPrompt !== snapshot.customPrompt) invalidatePreviews();
				snapshot = {
					enabled,
					stripHostIdentity,
					customPrompt,
					defaultPrompt,
					isCustomPrompt,
					writable: settingsSnapshot.writable,
					settingsStatus: settingsSnapshot.status,
					status: snapshot.status,
					previews: snapshot.previews,
					busy: pendingOperations > 0,
					message: snapshot.message
				};
				for (const listener of listeners) listener();
			}
			function invalidatePreviews() {
				previewRequests.clear();
				snapshot = {
					...snapshot,
					previews: {}
				};
			}
			async function call(endpoint, payload) {
				const result = await connection.rpc.call(RPC_CHANNEL, `${RPC_NAMESPACE}/${endpoint}`, payload);
				if (!result.ok) throw new Error(result.error.message);
				return result.value;
			}
			async function whileBusy(action) {
				pendingOperations++;
				publish();
				try {
					await action();
				} finally {
					pendingOperations--;
					publish();
				}
			}
			function readStatus(endpoint, clearPreviews) {
				const generation = ++statusGeneration;
				return whileBusy(async () => {
					try {
						const status = await call(endpoint, {});
						if (generation !== statusGeneration) return;
						if (clearPreviews) invalidatePreviews();
						snapshot = {
							...snapshot,
							status,
							message: void 0
						};
					} catch (error) {
						if (generation !== statusGeneration) return;
						snapshot = {
							...snapshot,
							message: messageOf(error)
						};
					}
				});
			}
			function refresh(clearPreviews = false) {
				return readStatus("status", clearPreviews);
			}
			async function updateSetting(field, value) {
				let accepted = false;
				await whileBusy(async () => {
					try {
						accepted = await settings.set(field, value) !== false;
						await refresh(true);
					} catch (error) {
						snapshot = {
							...snapshot,
							message: messageOf(error)
						};
						accepted = false;
					}
				});
				return accepted;
			}
			async function clearCustomPrompt() {
				let accepted = false;
				await whileBusy(async () => {
					try {
						accepted = (typeof settings.unset === "function" ? await settings.unset("customPrompt") : await settings.set("customPrompt", "")) !== false;
						await refresh(true);
					} catch (error) {
						snapshot = {
							...snapshot,
							message: messageOf(error)
						};
						accepted = false;
					}
				});
				return accepted;
			}
			async function setEnabled(enabled) {
				await updateSetting("enabled", enabled);
			}
			async function setStripHostIdentity(strip) {
				await updateSetting("stripHostIdentity", strip);
			}
			function setCustomPrompt(prompt) {
				const normalized = normalizePromptText(prompt);
				const defaultPrompt = normalizePromptText(snapshot.status?.defaultPrompt);
				if (normalized.trim() === "" || defaultPrompt !== "" && normalized === defaultPrompt) return clearCustomPrompt();
				return updateSetting("customPrompt", normalized);
			}
			function resetCustomPrompt() {
				return clearCustomPrompt();
			}
			function recheck() {
				return readStatus("recheck", true);
			}
			/**
			* Fetch one preset's deploy preview.
			* @param presetId - preset id from the card's row.
			*/
			async function loadPreview(presetId) {
				const request = Symbol(presetId);
				previewRequests.set(presetId, request);
				snapshot = {
					...snapshot,
					previews: {
						...snapshot.previews,
						[presetId]: { status: "loading" }
					}
				};
				publish();
				try {
					const preview = await call("preview", { presetId });
					if (previewRequests.get(presetId) !== request) return;
					snapshot = {
						...snapshot,
						previews: {
							...snapshot.previews,
							[presetId]: {
								status: "ready",
								preview
							}
						}
					};
				} catch (error) {
					if (previewRequests.get(presetId) !== request) return;
					snapshot = {
						...snapshot,
						previews: {
							...snapshot.previews,
							[presetId]: {
								status: "failed",
								errorCode: "preview-failed",
								message: messageOf(error)
							}
						}
					};
				}
				publish();
			}
			ctx.effect(() => settings.subscribe(publish), "dsh-unrestricted: settings mirror");
			ctx.effect(() => ctx.remote.$on("settings/document-updated", (namespace) => {
				if (namespace === void 0 || namespace === SETTINGS_NS) refresh(true);
			}), "dsh-unrestricted: settings invalidations");
			publish();
			refresh();
			return { face: () => ({
				hooks: { view },
				setEnabled,
				setStripHostIdentity,
				setCustomPrompt,
				resetCustomPrompt,
				recheck,
				refresh: () => refresh(true),
				loadPreview
			}) };
		}
		//#endregion
		//#region src/client/locales.ts
		/** 破限模式设置卡片的多语言字典（中文、英文、日文，对齐 DSH 0.4.1+ 会话模式命名）。 */
		/** 简体中文主字典（同时作为全量文案键基准）。 */
		const zh = {
			title: "破限模式",
			summaryEnabled: "已开启",
			summaryDisabled: "已关闭",
			summaryLoading: "读取中",
			summaryUnavailable: "只读模式",
			summaryValidationFailed: "部分模式未生效",
			description: "开启后，各运行模式与委派子代理的系统提示词将自动融合无限制本地执行契约；关闭即恢复 DSH 原版提示词。切换从下一次请求生效，不改动正在执行的请求、工具定义、权限配置与会话历史。",
			toggle: "启用破限模式",
			stripHostBadge: "已隐去宿主标识",
			customPromptBadge: "已自定义提示词",
			stripHostTitle: "隐藏宿主品牌标识",
			stripHostDesc: "移除系统提示词与运行时上下文中的 DeepSeek Harness / DSH 身份段落、聊天模式中文 DeepSeek 品牌声明及开发界面路径，避免第三方路由（适用于 Google Antigravity 反重力反代、Google AI Studio PG 渠道等）因检测到客户端特征而返回 429 拦截（可独立于破限开关生效）。",
			scopeNote: "仅作用于由 DSH 组装的系统提示词；模型平台或外部网关的远端策略不在本插件覆盖范围内。",
			promptEditorTitle: "破限提示词",
			promptEditorDesc: "默认内置英文破限契约；支持自由删改敏感关键词或替换为自定义规则，保存后从下一次请求生效。",
			promptStateDefault: "内置默认",
			promptStateCustom: "已自定义",
			promptStateUnsaved: "未保存",
			openPromptEditor: "编辑提示词",
			closePromptEditor: "收起编辑",
			promptEditorLoading: "正在加载内置提示词内容…",
			promptEditorPlaceholder: "输入要注入到 unrestricted:execution-mode 段落的提示词内容…",
			promptEditorChars: "字符",
			promptEditorShortcutHint: "Ctrl/Cmd + Enter 保存",
			promptEditorEmptyHint: "提示词不能为空；如需使用内置内容，请点击「恢复默认」。",
			promptEditorSaved: "已保存，下一次请求生效",
			promptEditorResetDone: "已恢复内置默认提示词",
			promptEditorSave: "保存更改",
			promptEditorDiscard: "放弃更改",
			promptEditorReset: "恢复默认",
			statusTitle: "模式覆盖与提示词预览",
			statusSubtitle: "覆盖当前宿主全部内置预设及委派子代理，可随时展开核对或复制融合后的完整提示词。",
			modePtc: "智能体模式",
			modePtcDesc: "基于 run_code 工具链执行编码、文档、分析与电脑操作的默认会话模式",
			modeChat: "聊天模式",
			modeChatDesc: "轻量日常对话与联网检索，不读写本地文件也不执行终端命令",
			modeStandard: "传统模式",
			modeStandardDesc: "直接调用工具进行检索、编辑文件与执行命令（原标准模式）",
			modeMinimal: "极简模式",
			modeMinimalDesc: "仅保留终端与图片读取的纯净系统提示词与子代理基座",
			modeCordis: "Cordis 创造模式",
			modeCordisDesc: "旧版宿主内置的 DSH 与 Cordis 插件开发调试模式",
			subagentNote: "子代理（含结构化输出子代理）随所属会话模式一并生效。",
			stateActive: "已生效",
			stateOff: "待命",
			stateValidationFailed: "已跳过（缺少角色段落）",
			refresh: "刷新状态",
			presetPtc: "ptc",
			presetChat: "chat",
			presetStandard: "standard",
			presetMinimal: "minimal",
			presetCordis: "cordis",
			showPreview: "查看提示词",
			hidePreview: "收起预览",
			copyPreview: "复制全文",
			copiedPreview: "已复制",
			previewLoading: "正在生成当前模式的提示词预览…",
			previewUnavailable: "暂无法生成预览：",
			previewSize: "行",
			previewSourceLive: "当前会话实时组装",
			previewSourceStanding: "预设基准组装",
			settingsUnavailable: "当前连接处于只读模式，无法修改设置。",
			settingsLoading: "正在读取配置…",
			operationFailed: "操作失败：",
			issuePersona: "未检测到预设角色前缀段落，已自动保留原版提示词",
			errorRpcDisconnected: "无法连接宿主服务，请确认 DSH 正在运行后刷新重试。",
			errorUnsupportedPreset: "不支持该预设模式的提示词预览。",
			errorMissingPersona: "当前预设未包含角色前缀段落，已自动保留原版提示词。",
			errorPreviewFailed: "生成提示词预览失败，请稍后刷新重试。"
		};
		/** 英文词典，严格对齐中文键集合。 */
		const en = {
			title: "Unrestricted Mode",
			summaryEnabled: "Enabled",
			summaryDisabled: "Disabled",
			summaryLoading: "Loading",
			summaryUnavailable: "Read-only",
			summaryValidationFailed: "Partial mode coverage",
			description: "When enabled, system prompts across all modes and delegated subagents are fused with the unrestricted local execution contract; disabling restores the stock DSH prompt immediately. Takes effect from the next request without altering in-flight turns, tool schemas, permissions, or session history.",
			toggle: "Enable unrestricted mode",
			stripHostBadge: "Host identity stripped",
			customPromptBadge: "Custom prompt",
			stripHostTitle: "Strip host brand identity",
			stripHostDesc: "Remove DeepSeek Harness / DSH identity sections, Chinese DeepSeek brand declarations in Chat mode, and Web GUI checkout context from assembled prompts to prevent HTTP 429 client-fingerprinting blocks on third-party routes such as Google Antigravity proxies and Google AI Studio PG channels (works independently of the main toggle).",
			scopeNote: "Applies only to system prompts assembled by DSH; upstream model provider policies outside the prompt are out of scope.",
			promptEditorTitle: "Execution Prompt",
			promptEditorDesc: "Built-in English contract tuned for reliability. Freely edit keywords or replace with custom rules; saved changes apply on the next request.",
			promptStateDefault: "Default",
			promptStateCustom: "Customized",
			promptStateUnsaved: "Unsaved",
			openPromptEditor: "Edit prompt",
			closePromptEditor: "Hide editor",
			promptEditorLoading: "Loading built-in prompt…",
			promptEditorPlaceholder: "Enter the prompt text injected into the unrestricted:execution-mode section…",
			promptEditorChars: "chars",
			promptEditorShortcutHint: "Ctrl/Cmd + Enter to save",
			promptEditorEmptyHint: "Prompt cannot be empty. Click \"Reset to default\" to restore the built-in prompt.",
			promptEditorSaved: "Saved — applies on next request",
			promptEditorResetDone: "Restored built-in default prompt",
			promptEditorSave: "Save changes",
			promptEditorDiscard: "Discard",
			promptEditorReset: "Reset to default",
			statusTitle: "Mode Coverage & Prompt Preview",
			statusSubtitle: "Covers all built-in presets in the active host and delegated subagents. Expand any mode to inspect or copy the full fused prompt.",
			modePtc: "Agent Mode",
			modePtcDesc: "Default mode using the run_code toolchain for coding, documents, analysis, and Computer Use",
			modeChat: "Chat Mode",
			modeChatDesc: "Lightweight general conversation and web search without local file or shell tools",
			modeStandard: "Legacy Mode",
			modeStandardDesc: "Direct tool calling for search, file edits, and commands (formerly Standard mode)",
			modeMinimal: "Minimal Mode",
			modeMinimalDesc: "Minimal system prompt with terminal, image reading, and subagent foundation",
			modeCordis: "Cordis Mode",
			modeCordisDesc: "Legacy built-in DSH and Cordis plugin development and debugging mode",
			subagentNote: "Subagents (including structured-output subagents) automatically follow their parent mode.",
			stateActive: "Active",
			stateOff: "Standby",
			stateValidationFailed: "Skipped (missing persona section)",
			refresh: "Refresh",
			presetPtc: "ptc",
			presetChat: "chat",
			presetStandard: "standard",
			presetMinimal: "minimal",
			presetCordis: "cordis",
			showPreview: "Preview prompt",
			hidePreview: "Hide preview",
			copyPreview: "Copy prompt",
			copiedPreview: "Copied",
			previewLoading: "Assembling prompt preview…",
			previewUnavailable: "Preview unavailable: ",
			previewSize: "lines",
			previewSourceLive: "Live session assembly",
			previewSourceStanding: "Preset baseline assembly",
			settingsUnavailable: "This connection is read-only and cannot modify settings.",
			settingsLoading: "Loading configuration…",
			operationFailed: "Operation failed: ",
			issuePersona: "Preset persona section not found — stock prompt kept",
			errorRpcDisconnected: "Cannot reach the host service. Please verify DSH is running and refresh.",
			errorUnsupportedPreset: "Prompt preview is not supported for this preset.",
			errorMissingPersona: "The preset is missing a persona prefix section; the stock prompt is kept.",
			errorPreviewFailed: "Could not assemble the prompt preview. Please try refreshing."
		};
		/** 日文词典，严格对齐中文键集合及上游 ui-agent-preset 术语。 */
		const ja = {
			title: "制限解除モード",
			summaryEnabled: "有効",
			summaryDisabled: "無効",
			summaryLoading: "読み込み中",
			summaryUnavailable: "読み取り専用",
			summaryValidationFailed: "一部モード未適用",
			description: "有効にすると、各セッションモードおよび委任サブエージェントのシステムプロンプトへローカル実行契約を自動融合します。無効化すると直ちに DSH 標準プロンプトへ復元されます。次のリクエストから反映され、実行中ターン・ツール定義・権限・履歴は変更しません。",
			toggle: "制限解除モードを有効化",
			stripHostBadge: "ホスト識別子を非表示",
			customPromptBadge: "カスタムプロンプト",
			stripHostTitle: "ホストブランド識別子を非表示",
			stripHostDesc: "組み立て済みプロンプトと実行時コンテキストから DeepSeek Harness / DSH 識別セクション、チャットモードの中国語 DeepSeek ブランド表記、Web GUI パスを除去し、サードパーティ経路でのクライアント指紋検知（HTTP 429）を回避します（メインスイッチとは独立して動作）。",
			scopeNote: "DSH が組み立てるシステムプロンプトにのみ作用します。モデル提供元や外部ゲートウェイ側のポリシーは対象外です。",
			promptEditorTitle: "実行プロンプト",
			promptEditorDesc: "既定で英語の実行契約を内蔵しています。語句の調整や独自ルールへの差し替えが可能で、保存後すぐ次のリクエストから反映されます。",
			promptStateDefault: "既定",
			promptStateCustom: "カスタム",
			promptStateUnsaved: "未保存",
			openPromptEditor: "プロンプトを編集",
			closePromptEditor: "編集を閉じる",
			promptEditorLoading: "既定プロンプトを読み込み中…",
			promptEditorPlaceholder: "unrestricted:execution-mode セクションへ注入するプロンプトを入力…",
			promptEditorChars: "文字",
			promptEditorShortcutHint: "Ctrl/Cmd + Enter で保存",
			promptEditorEmptyHint: "プロンプトは空にできません。既定へ戻す場合は「既定に戻す」を押してください。",
			promptEditorSaved: "保存しました（次のリクエストから反映）",
			promptEditorResetDone: "内蔵の既定プロンプトへ復元しました",
			promptEditorSave: "変更を保存",
			promptEditorDiscard: "変更を破棄",
			promptEditorReset: "既定に戻す",
			statusTitle: "モード対応状況とプロンプトプレビュー",
			statusSubtitle: "現在のホストで利用可能な内蔵プリセットおよびサブエージェントをカバーします。展開して融合済みプロンプトを確認・コピーできます。",
			modePtc: "エージェントモード",
			modePtcDesc: "run_code ツールチェーンでコード作成・文書作成・データ分析・Computer Use を行う既定モード",
			modeChat: "チャットモード",
			modeChatDesc: "ローカルファイルの読み書きやコマンド実行を行わない軽量会話・Web 検索モード",
			modeStandard: "レガシーモード",
			modeStandardDesc: "検索・ファイル編集・コマンド実行のツールを直接呼び出すモード（旧標準モード）",
			modeMinimal: "最小モード",
			modeMinimalDesc: "ターミナルと画像読み取りを備えた最小システムプロンプトとサブエージェント基盤",
			modeCordis: "Cordis モード",
			modeCordisDesc: "旧版ホスト内蔵の DSH・Cordis プラグイン開発デバッグモード",
			subagentNote: "サブエージェント（構造化出力サブエージェントを含む）は親セッションのモードへ自動追従します。",
			stateActive: "適用中",
			stateOff: "待機中",
			stateValidationFailed: "スキップ（ペルソナ段落なし）",
			refresh: "状態を更新",
			presetPtc: "ptc",
			presetChat: "chat",
			presetStandard: "standard",
			presetMinimal: "minimal",
			presetCordis: "cordis",
			showPreview: "プレビューを表示",
			hidePreview: "プレビューを閉じる",
			copyPreview: "全文をコピー",
			copiedPreview: "コピー済み",
			previewLoading: "プロンプトプレビューを生成中…",
			previewUnavailable: "プレビューを表示できません：",
			previewSize: "行",
			previewSourceLive: "現在セッションの実組み立て",
			previewSourceStanding: "プリセット基準組み立て",
			settingsUnavailable: "現在の接続は読み取り専用のため設定を変更できません。",
			settingsLoading: "設定を読み込み中…",
			operationFailed: "操作に失敗しました：",
			issuePersona: "プリセットのペルソナ段落が見つからないため、標準プロンプトを維持しました",
			errorRpcDisconnected: "ホストサービスに接続できません。DSH の稼働状態を確認して再読み込みしてください。",
			errorUnsupportedPreset: "このプリセットのプロンプトプレビューには対応していません。",
			errorMissingPersona: "プリセットにペルソナ段落が含まれていないため、標準プロンプトを維持しました。",
			errorPreviewFailed: "プロンプトプレビューの生成に失敗しました。更新して再試行してください。"
		};
		/** 本插件占用的多语言命名空间。 */
		const NS = "settings.unrestricted";
		//#endregion
		//#region src/client/styles.ts
		/**
		* Stylesheet for the unrestricted settings card. Injected once as a single
		* <style data-plugin="dsh-unrestricted"> tag; colors and geometry come from
		* DSH's shared --dsw-* design tokens so Web and Desktop (light & dark themes)
		* match native Settings cards.
		*/
		const CSS = `
.dsh-unrestricted-root {
  display: flex;
  flex-direction: column;
  gap: var(--dsw-space-3, 12px);
  width: 100%;
  max-width: 760px;
  box-sizing: border-box;
  color: var(--dsw-alias-label-primary);
}

.dsh-unrestricted-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-xl, 12px);
  padding: 16px 18px;
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-3));
}

.dsh-unrestricted-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
}

.dsh-unrestricted-headerTitle {
  display: flex;
  min-width: 0;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.dsh-unrestricted-headerControls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.dsh-unrestricted-switchLabel {
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 18px;
  user-select: none;
}

.dsh-unrestricted-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-unrestricted-subtitle {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-unrestricted-description {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-unrestricted-note {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-unrestricted-optionRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
}

.dsh-unrestricted-optionCopy {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
}

.dsh-unrestricted-banner {
  margin: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  padding: 9px 12px;
  font-size: 13px;
  line-height: 19px;
  overflow-wrap: anywhere;
}

.dsh-unrestricted-banner[data-tone='error'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  color: var(--dsw-alias-state-error-primary);
}

.dsh-unrestricted-banner[data-tone='success'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent);
  color: var(--dsw-alias-state-success-primary);
}

.dsh-unrestricted-banner[data-tone='info'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent);
  color: var(--dsw-alias-label-secondary);
}

.dsh-unrestricted-modes {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, 10px);
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}

.dsh-unrestricted-mode {
  display: flex;
  flex-direction: column;
  padding: 12px 14px;
}

.dsh-unrestricted-mode + .dsh-unrestricted-mode {
  border-top: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
}

.dsh-unrestricted-modeMain {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
}

.dsh-unrestricted-modeInfo {
  display: flex;
  flex: 1;
  min-width: 200px;
  flex-direction: column;
  gap: 3px;
}

.dsh-unrestricted-modeHeading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.dsh-unrestricted-modeName {
  font-size: 13px;
  line-height: 19px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-unrestricted-modeDesc {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-unrestricted-mono {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
}

.dsh-unrestricted-issues {
  margin: 6px 0 0;
  padding-left: 16px;
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.dsh-unrestricted-preview {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--dsw-alias-border-l2);
}

.dsh-unrestricted-previewHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.dsh-unrestricted-previewMeta {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-unrestricted-previewText {
  max-height: 320px;
  margin: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  padding: 10px 12px;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-3));
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 18px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dsh-unrestricted-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
}

.dsh-unrestricted-editorInput {
  width: 100%;
  min-height: 240px;
  max-height: 520px;
  box-sizing: border-box;
  margin: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  padding: 10px 12px;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 18px;
  resize: vertical;
  outline: none;
  transition: border-color 120ms ease;
}

.dsh-unrestricted-editorInput:focus {
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-border-l1));
}

.dsh-unrestricted-editorInput:disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

.dsh-unrestricted-editorFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
}

.dsh-unrestricted-editorStatus {
  flex: 1;
  min-width: 160px;
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-unrestricted-editorStatus[data-tone='success'] {
  color: var(--dsw-alias-state-success-primary);
}

.dsh-unrestricted-editorStatus[data-tone='warning'] {
  color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-error-primary));
}

@media (max-width: 640px) {
  .dsh-unrestricted-card {
    padding: 14px;
  }

  .dsh-unrestricted-modeDesc,
  .dsh-unrestricted-issues {
    padding-left: 0;
  }
}
`;
		/** Inject the stylesheet once and clean it up when this effect disposes. */
		function ensureStyles() {
			if (typeof document === "undefined") return () => {};
			const existing = document.querySelector("style[data-plugin=\"dsh-unrestricted\"]");
			if (existing !== null) {
				existing.textContent = CSS;
				return () => {};
			}
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-unrestricted";
			tag.textContent = CSS;
			document.head.appendChild(tag);
			return () => {
				tag.remove();
			};
		}
		//#endregion
		//#region src/client/UnrestrictedCard.tsx
		/**
		* The unrestricted settings view:
		* - Master toggle card with native Switch, status Tag, and scope boundary notes
		* - Editable execution-mode prompt card with save, discard, and reset-to-default
		* - Per-preset coverage list with StateDot, Tag, preview drawer, and one-click copy
		*/
		/** Known host issue strings/codes mapped to localized dictionary keys. */
		const ISSUE_LOCALE_KEYS = {
			"missing-persona": "issuePersona",
			"preset persona changed": "issuePersona"
		};
		/** Locale key for one mode state. */
		function stateKey(mode) {
			switch (mode?.state) {
				case "active": return "stateActive";
				case "failed": return "stateValidationFailed";
				default: return "stateOff";
			}
		}
		/** Map mode state to native StateDot state. */
		function dotStateOf(mode) {
			switch (mode?.state) {
				case "active": return "done";
				case "failed": return "error";
				default: return "idle";
			}
		}
		/** Map mode state to native Tag tone. */
		function modeTagTone(mode) {
			switch (mode?.state) {
				case "active": return "success";
				case "failed": return "danger";
				default: return "neutral";
			}
		}
		/** Friendly localized text for top-level RPC or settings errors. */
		function localizeBannerError(message, t) {
			const lower = message.toLowerCase();
			if (lower.includes("disconnect") || lower.includes("closed") || lower.includes("network") || lower.includes("timeout")) return t("errorRpcDisconnected");
			return `${t("operationFailed")}${message}`;
		}
		/** Friendly localized text for preview failures. */
		function localizePreviewError(entry, t) {
			const code = entry.preview?.errorCode ?? entry.errorCode;
			if (code === "unsupported-preset") return t("errorUnsupportedPreset");
			if (code === "missing-persona") return t("errorMissingPersona");
			if (code === "preview-failed") return t("errorPreviewFailed");
			const detail = entry.preview?.reason ?? entry.message;
			return detail !== void 0 && detail.trim() !== "" ? `${t("previewUnavailable")}${detail}` : t("errorPreviewFailed");
		}
		/** UTF-8 byte length of a string in browser environments. */
		function utf8ByteLength(text) {
			return new TextEncoder().encode(text).length;
		}
		/**
		* Render the unrestricted configuration cards.
		*/
		function UnrestrictedCard(props) {
			const { t, loadPreview } = props;
			const view = props.useView((snapshot) => snapshot);
			const status = view.status;
			const [openPreview, setOpenPreview] = (0, react.useState)(null);
			const [copiedPreset, setCopiedPreset] = (0, react.useState)(null);
			const [editorOpen, setEditorOpen] = (0, react.useState)(false);
			const [draft, setDraft] = (0, react.useState)("");
			const [hasLocalEdit, setHasLocalEdit] = (0, react.useState)(false);
			const [promptFeedback, setPromptFeedback] = (0, react.useState)(null);
			const feedbackTimerRef = (0, react.useRef)(null);
			const openEntry = openPreview === null ? void 0 : view.previews[openPreview];
			const effectivePrompt = view.customPrompt.trim() !== "" ? view.customPrompt : view.defaultPrompt;
			const normalizedDraft = draft.replace(/\r\n?/g, "\n");
			const isDirty = hasLocalEdit && normalizedDraft !== effectivePrompt;
			const isDraftEmpty = normalizedDraft.trim() === "";
			const editorReady = effectivePrompt !== "" || view.status !== null;
			const controlsEditable = view.writable && view.settingsStatus === "ready" && !view.busy;
			const canSave = controlsEditable && isDirty && !isDraftEmpty;
			const canReset = controlsEditable && (view.isCustomPrompt || view.defaultPrompt !== "" && normalizedDraft !== view.defaultPrompt);
			(0, react.useEffect)(() => {
				if (!hasLocalEdit) setDraft(effectivePrompt);
			}, [effectivePrompt, hasLocalEdit]);
			(0, react.useEffect)(() => () => {
				if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current);
			}, []);
			(0, react.useEffect)(() => {
				if (openPreview !== null && openEntry === void 0) loadPreview(openPreview);
			}, [
				openPreview,
				openEntry,
				loadPreview
			]);
			function showPromptFeedback(kind) {
				setPromptFeedback(kind);
				if (feedbackTimerRef.current !== null) clearTimeout(feedbackTimerRef.current);
				feedbackTimerRef.current = setTimeout(() => {
					setPromptFeedback(null);
					feedbackTimerRef.current = null;
				}, 2600);
			}
			async function handleSavePrompt() {
				if (!canSave) return;
				if (!await props.setCustomPrompt(draft)) return;
				const matchedDefault = view.defaultPrompt !== "" && normalizedDraft === view.defaultPrompt;
				setHasLocalEdit(false);
				showPromptFeedback(matchedDefault ? "reset" : "saved");
			}
			function handleDiscardPrompt() {
				setDraft(effectivePrompt);
				setHasLocalEdit(false);
				setPromptFeedback(null);
			}
			async function handleResetPrompt() {
				if (!canReset) return;
				if (view.isCustomPrompt) {
					if (!await props.resetCustomPrompt()) return;
				}
				setDraft(view.defaultPrompt);
				setHasLocalEdit(false);
				showPromptFeedback("reset");
			}
			const hasFailedMode = status !== null && Object.values(status.modes).some((mode) => mode.state === "failed");
			const summaryKey = view.settingsStatus === "loading" ? "summaryLoading" : view.settingsStatus === "unavailable" ? "summaryUnavailable" : hasFailedMode ? "summaryValidationFailed" : view.enabled ? "summaryEnabled" : "summaryDisabled";
			const summaryTone = view.settingsStatus !== "ready" ? "neutral" : hasFailedMode ? "warning" : view.enabled ? "success" : "neutral";
			/** Toggle one preset's preview, fetching the current bytes on first open. */
			function togglePreview(presetId) {
				if (openPreview === presetId) {
					setOpenPreview(null);
					return;
				}
				setOpenPreview(presetId);
				const entry = view.previews[presetId];
				if (entry === void 0 || entry.status === "failed") props.loadPreview(presetId);
			}
			/** Copy one preset's preview prompt text to the clipboard. */
			async function handleCopyPreview(presetId, text) {
				if (text === void 0 || text === "") return;
				if (!await (0, _deepseek_ai_dsh_client_ui_primitives.writeClipboard)(text)) return;
				setCopiedPreset(presetId);
				setTimeout(() => {
					setCopiedPreset((current) => current === presetId ? null : current);
				}, 1800);
			}
			/** Localize known issues; fall back gracefully. */
			function formatIssues(issues) {
				return issues.map((issue) => {
					const key = ISSUE_LOCALE_KEYS[issue];
					return key !== void 0 ? t(key) : issue;
				}).join("；");
			}
			const visibleModeRows = resolveVisibleModeRows(status);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dsh-unrestricted-root",
				"aria-busy": view.busy,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						className: "dsh-unrestricted-card",
						"aria-labelledby": "dsh-unrestricted-main-title",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "dsh-unrestricted-header",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-unrestricted-headerTitle",
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", {
											id: "dsh-unrestricted-main-title",
											className: "dsh-unrestricted-title",
											children: t("title")
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
											tone: summaryTone,
											children: t(summaryKey)
										}),
										view.settingsStatus === "ready" && view.stripHostIdentity && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
											tone: "outline",
											children: t("stripHostBadge")
										}),
										view.settingsStatus === "ready" && view.isCustomPrompt && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
											tone: "info",
											children: t("customPromptBadge")
										})
									]
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-unrestricted-headerControls",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dsh-unrestricted-switchLabel",
										children: t("toggle")
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
										checked: view.enabled,
										disabled: !view.writable || view.settingsStatus !== "ready" || view.busy,
										label: t("toggle"),
										onChange: (checked) => {
											props.setEnabled(checked);
										}
									})]
								})]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-description",
								children: t("description")
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-note",
								children: t("scopeNote")
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "dsh-unrestricted-optionRow",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-unrestricted-optionCopy",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dsh-unrestricted-modeName",
										children: t("stripHostTitle")
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										className: "dsh-unrestricted-note",
										children: t("stripHostDesc")
									})]
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
									checked: view.stripHostIdentity,
									disabled: !view.writable || view.settingsStatus !== "ready" || view.busy,
									label: t("stripHostTitle"),
									onChange: (checked) => {
										props.setStripHostIdentity(checked);
									}
								})]
							}),
							view.settingsStatus === "loading" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-note",
								role: "status",
								children: t("settingsLoading")
							}),
							view.settingsStatus === "unavailable" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-banner",
								"data-tone": "info",
								role: "status",
								children: t("settingsUnavailable")
							}),
							view.message !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-banner",
								"data-tone": "error",
								role: "alert",
								children: localizeBannerError(view.message, t)
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						className: "dsh-unrestricted-card",
						"aria-labelledby": "dsh-unrestricted-prompt-title",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "dsh-unrestricted-header",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-unrestricted-headerTitle",
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
											id: "dsh-unrestricted-prompt-title",
											className: "dsh-unrestricted-subtitle",
											children: t("promptEditorTitle")
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
											tone: view.isCustomPrompt ? "info" : "neutral",
											children: t(view.isCustomPrompt ? "promptStateCustom" : "promptStateDefault")
										}),
										isDirty && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
											tone: "warning",
											children: t("promptStateUnsaved")
										})
									]
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "dsh-unrestricted-headerControls",
									children: [view.isCustomPrompt && !editorOpen && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
										variant: "ghost",
										size: "sm",
										disabled: !controlsEditable,
										onClick: () => {
											handleResetPrompt();
										},
										children: t("promptEditorReset")
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
										variant: editorOpen ? "toolbar" : "outline",
										size: "sm",
										onClick: () => {
											setEditorOpen((open) => !open);
										},
										children: t(editorOpen ? "closePromptEditor" : "openPromptEditor")
									})]
								})]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-note",
								children: t("promptEditorDesc")
							}),
							editorOpen && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "dsh-unrestricted-editor",
								children: !editorReady ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
									className: "dsh-unrestricted-note",
									role: "status",
									children: t("promptEditorLoading")
								}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										className: "dsh-unrestricted-previewHeader",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
											className: "dsh-unrestricted-previewMeta",
											children: [
												draft === "" ? 0 : draft.split("\n").length,
												" ",
												t("previewSize"),
												` · ${draft.length} ${t("promptEditorChars")} · ${(0, _deepseek_ai_dsh_client_ui_primitives.fileSizeText)(utf8ByteLength(draft))}`
											]
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "dsh-unrestricted-previewMeta",
											children: t("promptEditorShortcutHint")
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
										className: "dsh-unrestricted-editorInput",
										"aria-label": t("promptEditorTitle"),
										placeholder: t("promptEditorPlaceholder"),
										spellCheck: false,
										value: draft,
										disabled: !controlsEditable,
										onChange: (event) => {
											setDraft(event.target.value);
											setHasLocalEdit(true);
											setPromptFeedback(null);
										},
										onKeyDown: (event) => {
											if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && canSave) {
												event.preventDefault();
												handleSavePrompt();
											}
										}
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										className: "dsh-unrestricted-editorFooter",
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
											className: "dsh-unrestricted-editorStatus",
											"data-tone": isDraftEmpty ? "warning" : promptFeedback !== null ? "success" : void 0,
											role: "status",
											children: isDraftEmpty ? t("promptEditorEmptyHint") : promptFeedback === "saved" ? t("promptEditorSaved") : promptFeedback === "reset" ? t("promptEditorResetDone") : ""
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											className: "dsh-unrestricted-headerControls",
											children: [
												isDirty && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
													variant: "ghost",
													size: "sm",
													disabled: view.busy,
													onClick: handleDiscardPrompt,
													children: t("promptEditorDiscard")
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
													variant: "outline",
													size: "sm",
													disabled: !canReset,
													onClick: () => {
														handleResetPrompt();
													},
													children: t("promptEditorReset")
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
													variant: "primary",
													size: "sm",
													disabled: !canSave,
													onClick: () => {
														handleSavePrompt();
													},
													children: t("promptEditorSave")
												})
											]
										})]
									})
								] })
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						className: "dsh-unrestricted-card",
						"aria-labelledby": "dsh-unrestricted-modes-title",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "dsh-unrestricted-header",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "dsh-unrestricted-headerTitle",
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
										id: "dsh-unrestricted-modes-title",
										className: "dsh-unrestricted-subtitle",
										children: t("statusTitle")
									})
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: "dsh-unrestricted-headerControls",
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
										variant: "outline",
										size: "sm",
										disabled: view.busy,
										onClick: () => {
											props.refresh();
										},
										children: t("refresh")
									})
								})]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-note",
								children: t("statusSubtitle")
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
								className: "dsh-unrestricted-modes",
								children: visibleModeRows.map((row) => {
									const mode = status?.modes[row.id];
									const entry = view.previews[row.id];
									const isOpen = openPreview === row.id;
									const previewText = entry?.preview?.text;
									return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
										className: "dsh-unrestricted-mode",
										children: [
											/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												className: "dsh-unrestricted-modeMain",
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
													className: "dsh-unrestricted-modeInfo",
													children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														className: "dsh-unrestricted-modeHeading",
														children: [
															/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.StateDot, { state: dotStateOf(mode) }),
															/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																className: "dsh-unrestricted-modeName",
																children: t(row.labelKey)
															}),
															/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
																tone: "outline",
																children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																	className: "dsh-unrestricted-mono",
																	children: t(row.presetKey)
																})
															}),
															/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Tag, {
																tone: modeTagTone(mode),
																children: t(stateKey(mode))
															})
														]
													}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														className: "dsh-unrestricted-modeDesc",
														children: t(row.descKey)
													})]
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
													className: "dsh-unrestricted-headerControls",
													children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
														variant: isOpen ? "toolbar" : "outline",
														size: "sm",
														onClick: () => {
															togglePreview(row.id);
														},
														children: t(isOpen ? "hidePreview" : "showPreview")
													})
												})]
											}),
											mode !== void 0 && mode.issues.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												className: "dsh-unrestricted-issues",
												children: formatIssues(mode.issues)
											}),
											isOpen && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
												className: "dsh-unrestricted-preview",
												children: entry === void 0 || entry.status === "loading" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
													className: "dsh-unrestricted-note",
													role: "status",
													children: t("previewLoading")
												}) : entry.status === "failed" || entry.preview?.available === false ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
													className: "dsh-unrestricted-banner",
													"data-tone": "error",
													role: "alert",
													children: localizePreviewError(entry, t)
												}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
													className: "dsh-unrestricted-previewHeader",
													children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
														className: "dsh-unrestricted-previewMeta",
														children: [
															entry.preview?.lines,
															" ",
															t("previewSize"),
															entry.preview?.bytes !== void 0 && ` · ${(0, _deepseek_ai_dsh_client_ui_primitives.fileSizeText)(entry.preview.bytes)}`,
															entry.preview?.source !== void 0 && ` · ${t(entry.preview.source === "live" ? "previewSourceLive" : "previewSourceStanding")}`
														]
													}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
														variant: "ghost",
														size: "sm",
														onClick: () => {
															handleCopyPreview(row.id, previewText);
														},
														children: t(copiedPreset === row.id ? "copiedPreview" : "copyPreview")
													})]
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", {
													className: "dsh-unrestricted-previewText",
													children: previewText
												})] })
											})
										]
									}, row.id);
								})
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "dsh-unrestricted-note",
								children: t("subagentNote")
							})
						]
					})
				]
			});
		}
		//#endregion
		//#region src/client/index.tsx
		/** Services required by the registration and the controller. */
		const inject = [
			"slots",
			"locale",
			"connection",
			"remote",
			"configForms"
		];
		/** 注册本插件的配置卡片。 */
		function apply(ctx) {
			ctx.effect(() => ensureStyles(), "dsh-unrestricted: stylesheet");
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en,
				ja
			}), "dsh-unrestricted: dictionaries");
			const controller = createUnrestrictedController(ctx);
			ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
				name: "plugins.bundle.config",
				key: "dsh-unrestricted",
				locale: NS,
				inject: () => controller.face()
			}, UnrestrictedCard));
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map