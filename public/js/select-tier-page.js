const payRegFeeBtn = document.querySelector(".payRegFee");
const planCardLabel = document.querySelectorAll(".plan-card-label");

planCardLabel.forEach((label, index) => {
  label.addEventListener("click", () => {
    switch (index) {
      case 0:
        payRegFeeBtn.textContent = "Pay ₦3000";
        break;
      case 1:
        payRegFeeBtn.textContent = "Pay ₦6000";
        break;
    }
  });
});
