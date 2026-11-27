import { addPage, NamedPage } from '@hydrooj/ui-default';

// 数字大屏入口已移至比赛页右侧「比赛操作」菜单（模板直接渲染），
// 这里保留占位，避免未来想注入 DOM 时 addPage 被移除需要重新注册。
// 页面内不再插入独立的大屏卡片。
addPage(new NamedPage(['contest_detail', 'homework_detail'], () => {
    // no-op
}));
