/**
 * tab-events.ts — tab 事件的**主进程侧**观察点。
 *
 * 两个后端（rpc-session / chat-backend/sdk-host）都把事件帧转发给渲染层
 * （`tab:rpc-event:{tabId}`）；员工调度器要在主进程里看到同一份帧（判定
 * `agent_settled`），而不渲染任何窗口。事件只发给观察者：没有观察者时是
 * 一次 Map 查询的代价（零开销路径）。
 */
type TabEventObserver = (tabId: string, event: Record<string, unknown>) => void;

const observers = new Set<TabEventObserver>();

/** 订阅全部 tab 事件帧；返回退订函数。 */
export function onTabEvent(observer: TabEventObserver): () => void {
  observers.add(observer);
  return () => observers.delete(observer);
}

/** 两个后端的 forwardEvent 在给窗口发帧前调用。永不抛。 */
export function emitTabEventObserved(tabId: string, event: Record<string, unknown>): void {
  if (observers.size === 0) return;
  for (const observer of observers) {
    try {
      observer(tabId, event);
    } catch {
      /* 坏观察者不得打断事件转发 */
    }
  }
}
