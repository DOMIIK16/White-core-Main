const payRegFeeBtn = document.querySelector(".payRegFee");

const planCardLabel = document.querySelectorAll(".plan-card-label");

function updatePaymentButton() {
  planCardLabel.forEach((label) => {
    const radioInput = label.querySelector(".tier-radio-input");

    if (radioInput.checked) {
      const price = Number(label.dataset.price);

      payRegFeeBtn.textContent = `Pay ₦${price.toLocaleString("en-NG")}`;
    }
  });
}

// Update the button when a tier is selected.
planCardLabel.forEach((label) => {
  const radioInput = label.querySelector(".tier-radio-input");

  radioInput.addEventListener("change", updatePaymentButton);
});

// Display the correct price immediately when the page loads.
updatePaymentButton();
