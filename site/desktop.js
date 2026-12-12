// Copy exactly what is shown. With scripting disabled or clipboard access denied the text stays selectable.
(() => {
  const button = document.querySelector("[data-build-copy]");
  if (!button) return;
  const command = document.querySelector("[data-build-command]");
  const feedback = document.querySelector(".desktop-feedback");
  const label = button.querySelector("span");
  const original = label.textContent;
  let reset;
  button.hidden = false;
  button.addEventListener("click", async () => {
    clearTimeout(reset);
    feedback.textContent = "";
    label.textContent = original;
    try {
      await navigator.clipboard.writeText(command.textContent);
      label.textContent = button.dataset.copied;
      reset = setTimeout(() => { label.textContent = original; }, 2500);
    } catch {
      feedback.textContent = button.dataset.manual;
      window.getSelection()?.selectAllChildren(command);
    }
  });
})();
