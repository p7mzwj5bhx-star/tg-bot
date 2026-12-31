const telegram = window.Telegram?.WebApp;

if (telegram) {
  telegram.ready();
  telegram.expand();
}

const buyButton = document.querySelector("#buy-button");
const currencyOptions = document.querySelector("#currency-options");
const currencyButtons = [...document.querySelectorAll(".currency-button")];
const requestPanel = document.querySelector("#request-panel");
const requestTitle = document.querySelector("#request-title");
const rateStatus = document.querySelector("#rate-status");
const walletInput = document.querySelector("#wallet-input");
const walletError = document.querySelector("#wallet-error");
const amountModeButtons = {
  crypto: document.querySelector("#mode-crypto"),
  rubles: document.querySelector("#mode-rubles"),
};
const cryptoField = document.querySelector("#crypto-field");
const rublesField = document.querySelector("#rubles-field");
const cryptoInput = document.querySelector("#crypto-input");
const rublesInput = document.querySelector("#rubles-input");
const cryptoLimitHint = document.querySelector("#crypto-limit-hint");
const cryptoLabel = document.querySelector("#crypto-label");
const cryptoResultRow = document.querySelector("#crypto-result-row");
const cryptoResultLabel = document.querySelector("#crypto-result-label");
const cryptoResultValue = document.querySelector("#crypto-result-value");
const amountError = document.querySelector("#amount-error");
const rateLabel = document.querySelector("#rate-label");
const rateValue = document.querySelector("#rate-value");
const marketRateValue = document.querySelector("#market-rate-value");
const marketRateCoin = document.querySelector("#market-rate-coin");
const totalValue = document.querySelector("#total-value");
const requestForm = document.querySelector("#request-form");
const createRequestButton = document.querySelector("#create-request");
const requestSuccess = document.querySelector("#request-success");
const successMark = document.querySelector(".success-mark");
const successCrypto = document.querySelector("#success-crypto");
const successTotal = document.querySelector("#success-total");
const cancelOrderButton = document.querySelector("#cancel-order");
const cancelNote = document.querySelector("#cancel-note");
const backToCurrenciesButton = document.querySelector("#back-to-currencies");
const successMessage = document.querySelector(".success-message");
const orderStatusOutput = document.querySelector("#order-status");
const orderCountdown = document.querySelector("#order-countdown");
const paymentNote = document.querySelector("#payment-note");
const payButton = document.querySelector("#pay-button");
const newOrderButton = document.querySelector("#new-order");
let activeCancelToken = "";
let activeOrderId = "";
let activeOrder = null;
let orderStatusTimer = null;
let orderCountdownTimer = null;
let choosingNewOrder = false;

const MARKUP_RATE = 0.25;
const FIXED_FEE_RUB = 100;
const MIN_PURCHASE_RUB = 2000;
const MAX_PURCHASE_RUB = 200000;
const MARKET_RATES_URL = "/api/market-rates";
let selectedCurrency = "";
let rapiraRublesPerCoin = null;
let marketRublesPerCoin = null;
let quoteToken = "";
let currentTotalRubles = null;
let rateRequestId = 0;
let amountMode = "crypto";

const ORDER_STATUS_LABELS = {
  waiting: "Ожидает оплаты",
  review: "Проверка оплаты",
  completed: "Завершена",
  cancelled: "Отменена",
  expired: "Время оплаты истекло",
};

function updateOrderCountdown(order) {
  if (orderCountdownTimer) clearInterval(orderCountdownTimer);
  orderCountdownTimer = null;
  if (order.status !== "waiting" || !order.expiresAt) {
    orderCountdown.hidden = true;
    return;
  }
  const expiresAt = Date.parse(order.expiresAt);
  if (!Number.isFinite(expiresAt)) {
    orderCountdown.hidden = true;
    return;
  }
  const render = () => {
    const remaining = Math.max(0, expiresAt - Date.now());
    const minutes = Math.floor(remaining / 60000);
    const seconds = Math.floor((remaining % 60000) / 1000);
    orderCountdown.hidden = false;
    orderCountdown.textContent = remaining > 0
      ? `⏳ Осталось на оплату: ${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
      : "⏳ Время оплаты истекло. Обновляем статус…";
    if (remaining <= 0) {
      clearInterval(orderCountdownTimer);
      orderCountdownTimer = null;
      refreshOrderStatus();
    }
  };
  render();
  if (expiresAt > Date.now()) orderCountdownTimer = setInterval(render, 1000);
}

function setPurchaseEnabled(enabled) {
  buyButton.disabled = !enabled;
  buyButton.setAttribute("aria-disabled", String(!enabled));
  currencyButtons.forEach((button) => {
    button.disabled = !enabled;
    button.setAttribute("aria-disabled", String(!enabled));
  });
  if (!enabled) {
    currencyOptions.hidden = true;
    buyButton.setAttribute("aria-expanded", "false");
  }
}

function showOrderStatus(order) {
  if (!order) return;
  activeOrder = order;
  activeOrderId = order.orderId || "";
  selectedCurrency = order.currency || selectedCurrency;
  requestTitle.textContent = `Заявка на ${selectedCurrency === "USDT" ? "USDT (TRC20)" : selectedCurrency}`;
  successCrypto.textContent = `${order.cryptoAmount || "—"} ${selectedCurrency}`;
  successTotal.textContent = formatRubles(Number(order.totalRubles));
  const label = order.statusLabel || ORDER_STATUS_LABELS[order.status] || "Статус обновляется";
  orderStatusOutput.textContent = label;
  orderStatusOutput.dataset.status = order.status || "";
  successMark.dataset.status = order.status || "";
  successMark.textContent = order.status === "review" ? "⌛" : ["cancelled", "expired"].includes(order.status) ? "×" : "✓";
  requestPanel.hidden = false;
  requestForm.hidden = true;
  requestSuccess.hidden = false;
  const purchaseLocked = order.status === "waiting" || order.status === "review";
  setPurchaseEnabled(!purchaseLocked);
  backToCurrenciesButton.hidden = purchaseLocked;
  updateOrderCountdown(order);
  activeCancelToken = order.cancelToken || "";

  if (order.status === "waiting") {
    requestSuccess.querySelector("h2").textContent = "Заявка успешно создана";
    successMessage.textContent = "Статус заявки будет обновляться здесь. После оплаты отправьте чек оператору.";
    cancelOrderButton.hidden = !order.canCancel || !activeCancelToken;
    cancelOrderButton.disabled = false;
    cancelOrderButton.textContent = "Отменить";
    cancelNote.textContent = "Отменить можно до начала проверки оплаты.";
    cancelNote.hidden = !order.canCancel;
    payButton.hidden = false;
    paymentNote.hidden = false;
    newOrderButton.hidden = true;
  } else if (order.status === "review") {
    requestSuccess.querySelector("h2").textContent = "Проверка оплаты";
    successMessage.textContent = "Оператор проверяет оплату. Новую заявку можно создать после завершения этой.";
    cancelOrderButton.hidden = true;
    cancelNote.hidden = true;
    payButton.hidden = true;
    paymentNote.hidden = true;
    newOrderButton.hidden = true;
  } else if (order.status === "completed") {
    requestSuccess.querySelector("h2").textContent = "Заявка завершена";
    successMessage.textContent = "Заявка завершена. Вы можете создать следующую.";
    cancelOrderButton.hidden = true;
    cancelNote.hidden = true;
    payButton.hidden = true;
    paymentNote.hidden = true;
    newOrderButton.hidden = false;
  } else if (order.status === "expired") {
    requestSuccess.querySelector("h2").textContent = "Время на оплату истекло";
    successMessage.textContent = "Заявка больше не ожидает оплату. Вы можете создать новую.";
    cancelOrderButton.hidden = true;
    cancelNote.hidden = true;
    payButton.hidden = true;
    paymentNote.hidden = true;
    newOrderButton.hidden = false;
  } else {
    requestSuccess.querySelector("h2").textContent = "Заявка отменена";
    successMessage.textContent = "Заявка отменена и больше не ожидает оплаты.";
    cancelOrderButton.hidden = true;
    cancelNote.hidden = true;
    payButton.hidden = true;
    paymentNote.hidden = true;
    newOrderButton.hidden = false;
  }
}

async function refreshOrderStatus({ showExisting = false } = {}) {
  if (!telegram?.initData || choosingNewOrder) return;
  try {
    const response = await fetch("/api/order-status", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ initData: telegram.initData }),
      cache: "no-store",
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error || "Не удалось загрузить статус заявки.");
    if (result.order && (showExisting || !activeOrderId || result.order.orderId === activeOrderId || result.order.status === "review")) {
      showOrderStatus(result.order);
    }
  } catch (error) {
    console.error("Could not refresh order status", error);
  }
}

function startOrderStatusPolling() {
  if (orderStatusTimer) clearInterval(orderStatusTimer);
  orderStatusTimer = setInterval(() => {
    if (!document.hidden) refreshOrderStatus();
  }, 10000);
}

async function loadRapiraRate(currency) {
  const requestId = ++rateRequestId;
  rateStatus.textContent = "Загружаем и фиксируем курсы…";
  rateStatus.hidden = false;
  rapiraRublesPerCoin = null;
  marketRublesPerCoin = null;
  quoteToken = "";
  cryptoInput.disabled = true;
  rublesInput.disabled = true;
  rateValue.textContent = "—";
  marketRateValue.textContent = "—";
  totalValue.textContent = "— ₽";

  try {
    const response = await fetch(`${MARKET_RATES_URL}?currency=${encodeURIComponent(currency)}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Locked rates HTTP ${response.status}`);
    const result = await response.json();
    if (requestId !== rateRequestId) return;

    rapiraRublesPerCoin = Number(result?.rapiraRublesPerCoin);
    marketRublesPerCoin = Number(result?.marketRublesPerCoin);
    quoteToken = typeof result?.quoteToken === "string" ? result.quoteToken : "";
    if (!rapiraRublesPerCoin) throw new Error(`No Rapira rate for ${currency}`);
    if (!Number.isFinite(marketRublesPerCoin) || marketRublesPerCoin <= 0) throw new Error(`No market rate for ${currency}`);
    if (!quoteToken) throw new Error("No signed quote returned");

    rateStatus.textContent = "Курсы зафиксированы при выборе валюты и не меняются в этой заявке.";
    rateStatus.hidden = false;
    rateValue.textContent = formatRate(rapiraRublesPerCoin);
    marketRateValue.textContent = formatRate(marketRublesPerCoin);
    updateCryptoInputLimits();
    cryptoInput.disabled = false;
    rublesInput.disabled = false;
    if (amountMode === "rubles") syncFromRubles();
    else syncFromCrypto();
  } catch (error) {
    if (requestId !== rateRequestId) return;
    console.error("Could not load Rapira rates", error);
    rateStatus.textContent = "Не удалось загрузить курсы. Проверьте соединение и попробуйте снова.";
    rapiraRublesPerCoin = null;
    marketRublesPerCoin = null;
    quoteToken = "";
  }
}

function formatNumber(value, decimals) {
  if (!Number.isFinite(value)) return "";
  return value.toFixed(decimals).replace(/0+$/, "").replace(/\.$/, "");
}

function formatRate(value) {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(value);
}

function formatRubles(value) {
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(value)} ₽`;
}

function coinPrecision() {
  return selectedCurrency === "USDT" ? 6 : 8;
}

function updateCryptoInputLimits() {
  if (!Number.isFinite(marketRublesPerCoin) || marketRublesPerCoin <= 0) return;
  const precision = coinPrecision();
  const scale = 10 ** precision;
  const minCrypto = Math.ceil((MIN_PURCHASE_RUB / marketRublesPerCoin) * scale) / scale;
  const maxCrypto = Math.floor((MAX_PURCHASE_RUB / marketRublesPerCoin) * scale) / scale;
  cryptoInput.min = minCrypto.toFixed(precision);
  cryptoInput.max = maxCrypto.toFixed(precision);
  cryptoLimitHint.textContent = `Допустимо: ${formatNumber(minCrypto, precision)}–${formatNumber(maxCrypto, precision)} ${selectedCurrency} (2 000–200 000 ₽)`;
}

function amountRangeError(desiredRubles) {
  if (desiredRubles < MIN_PURCHASE_RUB) return "Минимальная сумма покупки — 2 000 ₽.";
  if (desiredRubles > MAX_PURCHASE_RUB) return "Максимальная сумма покупки — 200 000 ₽.";
  return "";
}

function setAmountError(message) {
  amountError.textContent = message;
  amountError.hidden = !message;
  cryptoInput.removeAttribute("aria-invalid");
  rublesInput.removeAttribute("aria-invalid");
  if (message) {
    (amountMode === "rubles" ? rublesInput : cryptoInput).setAttribute("aria-invalid", "true");
  }
}

function clearAmountFields() {
  currentTotalRubles = null;
  cryptoInput.value = "";
  rublesInput.value = "";
  cryptoResultValue.textContent = "—";
  setAmountError("");
  totalValue.textContent = "— ₽";
}

function syncFromCrypto() {
  if (!rapiraRublesPerCoin || !marketRublesPerCoin) {
    totalValue.textContent = "— ₽";
    return;
  }
  const amount = Number(Number(cryptoInput.value).toFixed(coinPrecision()));
  if (!cryptoInput.value || !Number.isFinite(amount)) {
    rublesInput.value = "";
    cryptoResultValue.textContent = "—";
    currentTotalRubles = null;
    totalValue.textContent = "— ₽";
    setAmountError("");
    return;
  }
  const desiredRubles = Math.round(amount * marketRublesPerCoin);
  rublesInput.value = String(desiredRubles);
  cryptoResultValue.textContent = `${formatNumber(amount, coinPrecision())} ${selectedCurrency}`;
  const error = amountRangeError(desiredRubles);
  setAmountError(error);
  if (error) {
    currentTotalRubles = null;
    totalValue.textContent = "— ₽";
    return;
  }
  const totalRubles = Math.round(amount * rapiraRublesPerCoin * (1 + MARKUP_RATE) + FIXED_FEE_RUB);
  currentTotalRubles = totalRubles;
  totalValue.textContent = formatRubles(totalRubles);
}

function syncFromRubles() {
  if (!rapiraRublesPerCoin || !marketRublesPerCoin) return;
  const amount = Number(rublesInput.value);
  if (!rublesInput.value || !Number.isFinite(amount) || amount < 0) {
    cryptoInput.value = "";
    cryptoResultValue.textContent = "—";
    setAmountError("");
    currentTotalRubles = null;
    totalValue.textContent = "— ₽";
    return;
  }

  const desiredRubles = Math.round(amount);
  const cryptoAmount = desiredRubles / marketRublesPerCoin;
  cryptoInput.value = formatNumber(cryptoAmount, coinPrecision());
  cryptoResultValue.textContent = `${cryptoInput.value} ${selectedCurrency}`;
  const error = amountRangeError(desiredRubles);
  setAmountError(error);
  if (error) {
    currentTotalRubles = null;
    totalValue.textContent = "— ₽";
    return;
  }
  const roundedCryptoAmount = Number(cryptoInput.value);
  const totalRubles = Math.round(roundedCryptoAmount * rapiraRublesPerCoin * (1 + MARKUP_RATE) + FIXED_FEE_RUB);
  currentTotalRubles = totalRubles;
  totalValue.textContent = formatRubles(totalRubles);
}

function renderAmountMode() {
  const isCryptoMode = amountMode === "crypto";
  cryptoField.hidden = !isCryptoMode;
  rublesField.hidden = isCryptoMode;
  cryptoResultRow.hidden = isCryptoMode;
  amountModeButtons.crypto.setAttribute("aria-pressed", String(isCryptoMode));
  amountModeButtons.rubles.setAttribute("aria-pressed", String(!isCryptoMode));
  amountModeButtons.crypto.classList.toggle("is-active", isCryptoMode);
  amountModeButtons.rubles.classList.toggle("is-active", !isCryptoMode);
  amountModeButtons.crypto.textContent = `В ${selectedCurrency || "BTC"}`;
}

function setAmountMode(mode) {
  amountMode = mode;
  renderAmountMode();
  if (amountMode === "crypto") syncFromCrypto();
  else syncFromRubles();
  (amountMode === "crypto" ? cryptoInput : rublesInput).focus();
}

function decodeBase58(value) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return null;
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number > 0n) {
    bytes.unshift(Number(number & 255n));
    number >>= 8n;
  }
  for (const char of value) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  return new Uint8Array(bytes);
}

async function isValidBase58Check(value, versions) {
  const decoded = decodeBase58(value);
  if (!decoded || decoded.length !== 25 || !versions.includes(decoded[0])) return false;
  const payload = decoded.slice(0, 21);
  const checksum = decoded.slice(21);
  const firstHash = await crypto.subtle.digest("SHA-256", payload);
  const secondHash = await crypto.subtle.digest("SHA-256", firstHash);
  return [...checksum].every((byte, index) => byte === new Uint8Array(secondHash)[index]);
}

const BECH32_CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32Polymod(values) {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let index = 0; index < 5; index += 1) {
      if ((top >>> index) & 1) checksum ^= generators[index];
    }
  }
  return checksum >>> 0;
}

function isValidSegwitAddress(address, expectedHrp) {
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) return false;
  const normalized = address.toLowerCase();
  const separator = normalized.lastIndexOf("1");
  if (separator < 1 || separator + 7 > normalized.length || normalized.length > 90) return false;
  const hrp = normalized.slice(0, separator);
  if (hrp !== expectedHrp) return false;
  const data = [...normalized.slice(separator + 1)].map((char) => BECH32_CHARS.indexOf(char));
  if (data.some((value) => value < 0)) return false;
  const expandedHrp = [...hrp].map((char) => char.charCodeAt(0) >> 5)
    .concat([0], [...hrp].map((char) => char.charCodeAt(0) & 31));
  const checksum = bech32Polymod(expandedHrp.concat(data));
  const payload = data.slice(0, -6);
  const witnessVersion = payload[0];
  if (witnessVersion === undefined || witnessVersion > 16) return false;
  if ((witnessVersion === 0 && checksum !== 1) || (witnessVersion > 0 && checksum !== 0x2bc830a3)) return false;

  const bits = payload.slice(1);
  let accumulator = 0;
  let bitCount = 0;
  const program = [];
  for (const value of bits) {
    accumulator = (accumulator << 5) | value;
    bitCount += 5;
    while (bitCount >= 8) {
      bitCount -= 8;
      program.push((accumulator >>> bitCount) & 255);
    }
  }
  if (bitCount >= 5 || ((accumulator << (8 - bitCount)) & 255) !== 0) return false;
  return program.length >= 2 && program.length <= 40 && (witnessVersion !== 0 || [20, 32].includes(program.length));
}

async function isValidWallet(address, currency) {
  const trimmed = address.trim();
  if (currency === "BTC") {
    return isValidSegwitAddress(trimmed, "bc") || await isValidBase58Check(trimmed, [0x00, 0x05]);
  }
  if (currency === "LTC") {
    return isValidSegwitAddress(trimmed, "ltc") || await isValidBase58Check(trimmed, [0x30, 0x32]);
  }
  if (currency === "USDT") return isValidBase58Check(trimmed, [0x41]);
  return false;
}

async function validateWallet() {
  const address = walletInput.value.trim();
  if (!address) {
    walletInput.setAttribute("aria-invalid", "true");
    walletError.textContent = "Введите адрес кошелька.";
    walletError.hidden = false;
    return false;
  }
  const currentAddress = address;
  const valid = await isValidWallet(address, selectedCurrency);
  if (walletInput.value.trim() !== currentAddress) return false;
  walletInput.setAttribute("aria-invalid", String(!valid));
  walletError.textContent = valid ? "" : `Адрес введён неверно для ${selectedCurrency}. Проверьте сеть и адрес.`;
  walletError.hidden = valid;
  return valid;
}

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
    if (button.disabled) return;
    const choice = button.textContent.trim();
    if (!activeOrderId || choosingNewOrder || activeOrder?.status === "cancelled" || activeOrder?.status === "completed") {
      choosingNewOrder = true;
      activeOrder = null;
      activeOrderId = "";
    }
    selectedCurrency = choice === "USDT (TRC20)" ? "USDT" : choice;
    requestTitle.textContent = `Заявка на ${choice}`;
    cryptoLabel.textContent = `Сумма ${selectedCurrency}`;
    rateLabel.textContent = `Курс, ₽ за ${selectedCurrency}`;
    marketRateCoin.textContent = selectedCurrency;
    cryptoResultLabel.textContent = `Вы получите ${selectedCurrency}`;
    cryptoInput.step = selectedCurrency === "USDT" ? "0.000001" : "0.00000001";
    amountMode = "crypto";
    renderAmountMode();
    currencyOptions.hidden = true;
    requestPanel.hidden = false;
    requestForm.hidden = false;
    requestSuccess.hidden = true;
    walletInput.value = "";
    walletInput.removeAttribute("aria-invalid");
    walletError.hidden = true;
    clearAmountFields();
    loadRapiraRate(selectedCurrency);
    walletInput.focus();
    if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
  });
});

cryptoInput.addEventListener("input", syncFromCrypto);
rublesInput.addEventListener("input", syncFromRubles);
amountModeButtons.crypto.addEventListener("click", () => setAmountMode("crypto"));
amountModeButtons.rubles.addEventListener("click", () => setAmountMode("rubles"));
walletInput.addEventListener("blur", () => {
  if (walletInput.value.trim()) validateWallet();
});

createRequestButton.addEventListener("click", async () => {
  if (createRequestButton.disabled) return;
  const enteredAmount = amountMode === "rubles" ? Number(rublesInput.value) : Number(cryptoInput.value);
  if (!Number.isFinite(enteredAmount) || enteredAmount <= 0 || !rapiraRublesPerCoin || !marketRublesPerCoin || !Number.isFinite(currentTotalRubles)) {
    rateStatus.textContent = "Введите сумму в заданном диапазоне и дождитесь загрузки курсов.";
    rateStatus.hidden = false;
    return;
  }
  const desiredRubles = amountMode === "rubles"
    ? Math.round(enteredAmount)
    : Math.round(enteredAmount * marketRublesPerCoin);
  const amountErrorMessage = amountRangeError(desiredRubles);
  if (amountErrorMessage) {
    setAmountError(amountErrorMessage);
    (amountMode === "rubles" ? rublesInput : cryptoInput).focus();
    return;
  }
  const isValid = await validateWallet();
  if (!isValid) {
    walletInput.focus();
    return;
  }

  createRequestButton.disabled = true;
  createRequestButton.textContent = "Создаём заявку…";
  rateStatus.hidden = true;
  try {
    const response = await fetch("/api/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        initData: telegram?.initData || "",
        currency: selectedCurrency,
        wallet: walletInput.value.trim(),
        amountMode,
        amount: enteredAmount,
        quoteToken,
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 409) {
        choosingNewOrder = false;
        await refreshOrderStatus({ showExisting: true });
      }
      throw new Error(result?.error || "Не удалось создать заявку.");
    }
    choosingNewOrder = false;
    showOrderStatus({
      ...result,
      currency: selectedCurrency,
      status: "waiting",
      statusLabel: ORDER_STATUS_LABELS.waiting,
      canCancel: Boolean(result.cancelToken),
    });
    startOrderStatusPolling();
  } catch (error) {
    rateStatus.textContent = error.message || "Не удалось создать заявку. Попробуйте ещё раз.";
    rateStatus.hidden = false;
  } finally {
    createRequestButton.disabled = false;
    createRequestButton.textContent = "Создать заявку";
  }
  if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
});

cancelOrderButton.addEventListener("click", async () => {
  if (!activeCancelToken || cancelOrderButton.disabled) return;
  cancelOrderButton.disabled = true;
  cancelOrderButton.textContent = "Отменяем…";
  cancelNote.hidden = true;
  try {
    const response = await fetch("/api/cancel-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        initData: telegram?.initData || "",
        cancelToken: activeCancelToken,
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 409) {
        await refreshOrderStatus();
        if (activeOrder?.status !== "review") {
          activeCancelToken = "";
          cancelOrderButton.hidden = true;
          cancelNote.textContent = result?.error || "Заявку уже нельзя отменить.";
          cancelNote.hidden = false;
        }
        return;
      }
      throw new Error(result?.error || "Не удалось отменить заявку.");
    }
    showOrderStatus({
      ...(activeOrder || {}),
      status: "cancelled",
      statusLabel: ORDER_STATUS_LABELS.cancelled,
      canCancel: false,
      cancelToken: "",
    });
    await refreshOrderStatus();
  } catch (error) {
    cancelNote.textContent = error.message || "Не удалось отменить заявку. Попробуйте ещё раз.";
    cancelNote.hidden = false;
  } finally {
    if (activeCancelToken) {
      cancelOrderButton.disabled = false;
      cancelOrderButton.textContent = "Отменить";
    }
  }
  if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
});

document.querySelector("#back-to-currencies").addEventListener("click", () => {
  requestPanel.hidden = true;
  currencyOptions.hidden = false;
  document.querySelector(".currency-button")?.focus();
});

newOrderButton.addEventListener("click", () => {
  choosingNewOrder = true;
  activeOrder = null;
  activeOrderId = "";
  activeCancelToken = "";
  setPurchaseEnabled(true);
  if (orderStatusTimer) clearInterval(orderStatusTimer);
  orderStatusTimer = null;
  requestPanel.hidden = true;
  requestForm.hidden = false;
  requestSuccess.hidden = true;
  currencyOptions.hidden = false;
  buyButton.setAttribute("aria-expanded", "true");
  cancelOrderButton.hidden = true;
  payButton.hidden = false;
  paymentNote.hidden = false;
  clearAmountFields();
  document.querySelector(".currency-button")?.focus();
});

refreshOrderStatus({ showExisting: true });
startOrderStatusPolling();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshOrderStatus();
});

document.querySelector("#operator-button").addEventListener("click", () => {
  if (telegram?.HapticFeedback) telegram.HapticFeedback.impactOccurred("light");
});
