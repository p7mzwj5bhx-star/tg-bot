const telegram = window.Telegram?.WebApp;

if (telegram) {
  telegram.ready();
  telegram.expand();
}

const buyButton = document.querySelector("#buy-button");
const currencyOptions = document.querySelector("#currency-options");

buyButton.addEventListener("click", () => {
  currencyOptions.hidden = !currencyOptions.hidden;
  buyButton.setAttribute("aria-expanded", String(!currencyOptions.hidden));
  if (!currencyOptions.hidden) {
    currencyOptions.querySelector(".currency-button")?.focus();
  }
  if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
});

// Currency buttons are ready for the next purchase step.
document.querySelectorAll(".currency-button, #operator-button").forEach((button) => {
  button.addEventListener("click", () => {
    if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
  });
});
