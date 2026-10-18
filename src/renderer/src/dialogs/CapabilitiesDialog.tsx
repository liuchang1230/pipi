/**
 * CapabilitiesDialog — 能力体检面板。
 *
 * 它回答的是一个**问题**，不是一张表：「这个 agent 现在缺什么？」
 * 所以默认只列需要处理的行（fail / warn）；全部正常时只留一行摘要
 * （2026-10-17 用户反馈：六项全摊开「太多没用的东西」）——会话目标、pi 运行时
 * 这类事实只有在「查看全部」里才出现。
 *
 * 两种表态仍然是刻意的：`unknown` 不画成红（读不到 ≠ 不存在），修复按钮只给
 * **真的能按**的两件事（同步扩展包 / 打开模型与搜索设置）。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Icon } from "../components/Icon";
import { useOverlayDismiss } from "../components/overlay-dismiss";
import { useUiStore } from "../stores/uiStore";
import { CAPABILITY_INVENTORY_FILE, type CapabilityItem, type CapabilityReport, type CapabilityStatus } from "../../../shared/capabilities";

const STATUS_TEXT: Record<CapabilityStatus, string> = {
  ok: "正常",
  warn: "注意",
  fail: "缺失",
  unknown: "未知",
};

function StatusDot({ status }: { status: CapabilityStatus }) {
  return <span className={`cap-dot cap-dot-${status}`} title={STATUS_TEXT[status]} aria-label={STATUS_TEXT[status]} />;
}

function CapRow({ item, fix }: { item: CapabilityItem; fix: (item: CapabilityItem) => ReactNode }) {
  return (
    <div className={`cap-row cap-row-${item.status}`}>
      <StatusDot status={item.status} />
      <div className="cap-main">
        <div className="cap-head">
          <span className="cap-label">{item.label}</span>
          {item.detail && <span className="cap-detail">{item.detail}</span>}
        </div>
        {item.hint && <div className="cap-hint">{item.hint}</div>}
      </div>
      {fix(item)}
    </div>
  );
}

export function CapabilitiesDialog({ tabId, onClose }: { tabId: string; onClose: () => void }) {
  const [report, setReport] = useState<CapabilityReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const overlayDismiss = useOverlayDismiss(onClose);

  const inspect = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setReport(await window.api.capabilities.inspect(tabId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [tabId]);

  useEffect(() => {
    void inspect();
  }, [inspect]);

  const openModels = () => {
    onClose();
    useUiStore.getState().openAppDialog("model-config");
  };

  const syncPackages = async () => {
    setSyncing(true);
    try {
      const result = await window.api.update.syncPackagesTarget(tabId);
      useUiStore.getState().showToast(
        result.ok
          ? "扩展包已同步；重开该目标的会话后能力清单会刷新"
          : `同步扩展包失败：${result.error ?? result.output}`,
        result.ok ? "ok" : "err",
      );
      await inspect();
    } finally {
      setSyncing(false);
    }
  };

  const copyAll = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 1));
      useUiStore.getState().showToast("能力报告已复制", "ok");
    } catch {
      useUiStore.getState().showToast("复制失败（剪贴板不可用）", "err");
    }
  };

  const itemFix = (item: CapabilityItem) => {
    if (item.fix === "open-models" || item.fix === "open-search") {
      return <button className="btn btn-small" onClick={openModels}>打开模型与搜索设置</button>;
    }
    if (item.fix === "sync-packages") {
      return <button className="btn btn-small" disabled={syncing} onClick={() => void syncPackages()}>同步扩展包</button>;
    }
    return null;
  };

  const issues = report?.items.filter((item) => item.status === "fail" || item.status === "warn") ?? [];

  return (
    <div className="dialog-overlay" {...overlayDismiss}>
      <div className="dialog cap-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-title">能力体检</div>
        <div className="dialog-body">
          {report && (
            <div className="cap-target" title={report.target.label}>
              <Icon name="puzzle" />
              <span className="cap-target-label">{report.target.label}</span>
            </div>
          )}

          {busy && !report && <div className="dialog-status">正在读取目标机的能力清单…</div>}
          {error && <div className="dialog-status dialog-status-err">读取失败：{error}</div>}

          {report && issues.length === 0 && (
            <div className="cap-healthy">
              <div className="cap-healthy-head">
                <span className="cap-dot cap-dot-ok" />
                能力齐全
              </div>
              <div className="cap-healthy-summary">{report.summary}</div>
            </div>
          )}

          {report && issues.length > 0 && (
            <div className="cap-list">
              {issues.map((item) => (
                <CapRow key={item.id} item={item} fix={itemFix} />
              ))}
            </div>
          )}

          {report && (
            <details className="cap-all">
              <summary>查看全部 {report.items.length} 项</summary>
              <div className="cap-list cap-list-all">
                {report.items.map((item) => (
                  <CapRow key={item.id} item={item} fix={itemFix} />
                ))}
              </div>
            </details>
          )}

          <p className="dialog-note">
            清单由随包扩展在会话启动时写入 {CAPABILITY_INVENTORY_FILE}；重开该目标的会话即可刷新。
          </p>
        </div>
        <div className="dialog-actions">
          <button className="btn" onClick={() => void copyAll()} disabled={!report}>复制报告</button>
          <button className="btn" onClick={() => void inspect()} disabled={busy || syncing}>
            {busy ? "读取中…" : "重新扫描"}
          </button>
          <button className="btn btn-primary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
