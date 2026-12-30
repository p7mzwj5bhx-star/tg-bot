const telegram = window.Telegram?.WebApp;

if (telegram) {
  telegram.ready();
  telegram.expand();
}

// Actions will be connected to the purchase flow and operator chat in the next step.
document.querySelectorAll(".action").forEach((button) => {
  button.addEventListener("click", () => {
    if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
  });
});
