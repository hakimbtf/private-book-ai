(function () {
  var currentScript =
    document.currentScript ||
    document.querySelector('script[src*="embed.js"][data-src]');
  if (!currentScript) return;

  var appSrc = currentScript.getAttribute("data-src") || "./?embed=1";
  if (window.location.protocol === "file:") {
    console.warn("Private Book AI embed requires an HTTP/HTTPS origin (e.g. npm run dev or static hosting).");
  }
  var label = currentScript.getAttribute("data-label") || "Ask About a PDF";
  var accent = currentScript.getAttribute("data-accent") || "#9a4d12";

  var isOpen = false;

  var btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("aria-expanded", "false");
  Object.assign(btn.style, {
    position: "fixed",
    right: "20px",
    bottom: "20px",
    zIndex: "999998",
    padding: "12px 18px",
    borderRadius: "999px",
    border: "none",
    backgroundColor: accent,
    color: "#ffffff",
    fontFamily: "system-ui, -apple-system, sans-serif",
    fontSize: "14px",
    fontWeight: "600",
    cursor: "pointer",
    boxShadow: "0 10px 25px rgba(0, 0, 0, 0.2)",
  });

  var drawer = document.createElement("div");
  drawer.setAttribute("role", "dialog");
  drawer.setAttribute("aria-label", "Private Book Assistant");
  Object.assign(drawer.style, {
    position: "fixed",
    right: "20px",
    bottom: "76px",
    width: "min(440px, calc(100vw - 24px))",
    height: "min(640px, calc(100vh - 104px))",
    zIndex: "999999",
    borderRadius: "14px",
    overflow: "hidden",
    boxShadow: "0 18px 45px rgba(0, 0, 0, 0.28)",
    border: "1px solid rgba(0, 0, 0, 0.14)",
    backgroundColor: "#faf7f2",
    display: "none",
  });

  var iframe = document.createElement("iframe");
  iframe.title = "Private Book AI";
  iframe.allow = "cross-origin-isolated";
  Object.assign(iframe.style, {
    width: "100%",
    height: "100%",
    border: "0",
  });

  drawer.appendChild(iframe);
  document.body.appendChild(drawer);
  document.body.appendChild(btn);

  btn.addEventListener("click", function () {
    isOpen = !isOpen;
    if (isOpen && !iframe.src) {
      iframe.src = appSrc;
    }
    drawer.style.display = isOpen ? "block" : "none";
    btn.setAttribute("aria-expanded", String(isOpen));
    btn.textContent = isOpen ? "Close Book AI" : label;
  });
})();
