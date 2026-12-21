var bankSelect = document.getElementById("payout-bank-code");
var accountNumberInput = document.getElementById("payout-account-number");
var accountNameInput = document.getElementById("payout-account-name");
var bankNameInput = document.getElementById("payout-bank-name");
var verifyButton = document.getElementById("verify-bank-account-btn");
var saveButton = document.getElementById("save-payout-account-btn");
var verificationMessage = document.getElementById("bank-verification-message");

var verifiedAccountNumber = "";
var verifiedBankCode = "";

// Load banks
async function loadBanks() {
  try {
    var response = await fetch("/api/banks");
    var result = await response.json();

    if (!result.success) {
      throw new Error(result.message);
    }

    bankSelect.innerHTML = '<option value="">Select your bank</option>';

    result.banks.forEach(function (bank) {
      var option = document.createElement("option");

      option.value = bank.code;
      option.textContent = bank.name;
      option.dataset.name = bank.name;

      bankSelect.appendChild(option);
    });
  } catch (error) {
    bankSelect.innerHTML = '<option value="">Unable to load banks</option>';
    verificationMessage.textContent = error.message;
  }
}

loadBanks();

// Clear previous verification whenever details change
function clearVerification() {
  verifiedAccountNumber = "";
  verifiedBankCode = "";

  accountNameInput.value = "";
  bankNameInput.value = "";

  saveButton.disabled = true;
  verificationMessage.textContent = "";
}

accountNumberInput.addEventListener("input", clearVerification);
bankSelect.addEventListener("change", clearVerification);

// Verify account
verifyButton.addEventListener("click", async function () {
  var accountNumber = accountNumberInput.value.trim();
  var bankCode = bankSelect.value;

  if (!/^\d{10}$/.test(accountNumber)) {
    verificationMessage.textContent = "Enter a valid 10-digit account number.";
    return;
  }

  if (!bankCode) {
    verificationMessage.textContent = "Please select your bank.";
    return;
  }

  verifyButton.disabled = true;
  verificationMessage.textContent = "Verifying account...";

  try {
    var response = await fetch("/api/verify-bank-account", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        accountNumber: accountNumber,
        bankCode: bankCode,
      }),
    });

    var result = await response.json();

    if (!response.ok || !result.success) {
      throw new Error(result.message || "Account verification failed.");
    }

    accountNameInput.value = result.accountName;

    var selectedBank = bankSelect.options[bankSelect.selectedIndex];

    bankNameInput.value = selectedBank.dataset.name;

    verifiedAccountNumber = accountNumber;
    verifiedBankCode = bankCode;

    verificationMessage.textContent = "Account verified successfully!";
    saveButton.disabled = false;
  } catch (error) {
    verificationMessage.textContent = error.message;
    clearVerification();
  } finally {
    verifyButton.disabled = false;
  }
});

// Prevent submission if details have changed since verification
document
  .querySelector(".update-withdrawal-account-form")
  .addEventListener("submit", function (event) {
    if (
      accountNumberInput.value.trim() !== verifiedAccountNumber ||
      bankSelect.value !== verifiedBankCode ||
      !verifiedAccountNumber
    ) {
      event.preventDefault();
      verificationMessage.textContent =
        "Please verify your account before saving.";
    }
  });
