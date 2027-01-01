// Only send events on the public site. Blocked analytics never affect navigation.
const liveSite = location.hostname === "playleh.com" || location.hostname === "www.playleh.com";
function gtag() {
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push(arguments);
}
function recordEvent(name, fields) {
  if (liveSite) gtag("event", name, fields);
}

document.querySelectorAll("[data-picker]").forEach((group) => {
  const controls = group.querySelectorAll("button");
  function select(active) {
    for (const control of controls) {
      control.setAttribute("aria-pressed", String(control === active));
      document.getElementById(control.getAttribute("aria-controls")).hidden = control !== active;
    }
  }
  for (const control of controls) {
    control.addEventListener("click", () => {
      select(control);
      recordEvent("preview_selection", {
        section: group.dataset.picker,
        choice: control.getAttribute("aria-controls"),
      });
    });
  }
  select(group.querySelector('[aria-pressed="true"]'));
  group.hidden = false;
});

document.querySelectorAll(".switch").forEach((control) => {
  const answer = document.getElementById(control.getAttribute("aria-controls"));
  function toggle(enabled) {
    control.setAttribute("aria-checked", String(enabled));
    answer.querySelector("[data-enabled]").hidden = !enabled;
    answer.querySelector("[data-disabled]").hidden = enabled;
  }
  toggle(true);
  control.hidden = false;
  control.addEventListener("click", () => {
    const enabled = control.getAttribute("aria-checked") !== "true";
    toggle(enabled);
    recordEvent("rule_toggle", { rule: control.closest(".demo").id, enabled });
  });
});

for (const link of document.querySelectorAll("[data-store]")) {
  link.addEventListener("click", () =>
    recordEvent("store_click", {
      store: link.dataset.store,
      placement: link.closest("#download") ? "footer" : "hero",
    }),
  );
}
for (const input of document.querySelectorAll('[name="table-preview"], [name="fei-count"], #all-matching')) {
  input.addEventListener("change", () =>
    recordEvent("preview_selection", {
      section: input.name || input.id,
      choice: input.type === "checkbox" ? String(input.checked) : input.value,
    }),
  );
}

if (liveSite) {
  const tag = document.createElement("script");
  tag.src = "https://www.googletagmanager.com/gtag/js?id=G-B77QZL1F56";
  tag.async = true;
  gtag("js", new Date());
  gtag("config", "G-B77QZL1F56");
  document.head.append(tag);
}
