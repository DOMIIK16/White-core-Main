const pages = document.querySelectorAll(".page");
const nextBtn = document.querySelector(".next-btn");
const payRegFeeBtn = document.querySelector(".payRegFee");
const planCardLabel = document.querySelectorAll(".plan-card-label");
const step1Inputs = document.querySelectorAll(".user-details-container input");

nextBtn.addEventListener("click", () => {
  for (const input of step1Inputs) {
    if (!input.reportValidity()) return; // Shows browser validation popup & stops
  }
  pages.forEach((page) => {
    page.classList.remove("active");
  });
  pages[1].classList.add("active");
});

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
