// 페인트 직전에 저장된 테마를 html.data-theme 에 반영 — FOUC 방지.
// 기본은 light, localStorage('wms_theme')==='dark' 일 때만 dark 적용.
// layout.tsx 의 <script src="/theme-init.js"> 로 head 에 동기 로드된다.
(function () {
  try {
    var t = localStorage.getItem("wms_theme");
    if (t === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    }
  } catch (e) {}
})();
