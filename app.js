const telegram = window.Telegram?.WebApp;

if (telegram) {
  telegram.ready();
  telegram.expand();
}

const buyButton = document.querySelector("#buy-button");
const currencyOptions = document.querySelector("#currency-options");
const requestPanel = document.querySelector("#request-panel");
const requestTitle = document.querySelector("#request-title");

buyButton.addEventListener("click", () => {
  currencyOptions.hidden = !currencyOptions.hidden;
  buyButton.setAttribute("aria-expanded", String(!currencyOptions.hidden));
  if (!currencyOptions.hidden) {
    currencyOptions.querySelector(".currency-button")?.focus();
  }
  if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
});

document.querySelectorAll(".currency-button").forEach((button) => {
  button.addEventListener("click", () => {
    requestTitle.textContent = `Заявка на ${button.textContent.trim()}`;
    currencyOptions.hidden = true;
    requestPanel.hidden = false;
    document.querySelector("#request-form input")?.focus();
    if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
  });
});

document.querySelector("#back-to-currencies").addEventListener("click", () => {
  requestPanel.hidden = true;
  currencyOptions.hidden = false;
  document.querySelector(".currency-button")?.focus();
});

document.querySelector("#operator-button").addEventListener("click", () => {
  if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
});
