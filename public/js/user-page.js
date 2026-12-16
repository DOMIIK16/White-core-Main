const dropBtn = document.querySelector(".drop");
const sidePane = document.querySelector(".side-pane");
const pageName = document.querySelector(".page-name");

if (dropBtn && sidePane) {
  dropBtn.addEventListener("click", () => {
    sidePane.classList.toggle("drop-pressed");
  });
}

const pages = document.querySelectorAll(".page");
const pageOptions = document.querySelectorAll(".option");

pageOptions.forEach((option) => {
  option.addEventListener("click", () => {
    const target = option.classList.contains("settings") ? 1 : 0;

    pages.forEach((page, index) => {
      page.classList.toggle("active", index === target);
    });
    if (pageName)
      pageName.textContent = target === 1 ? "Settings" : "Dashboard";

    if (sidePane) {
      sidePane.classList.remove("drop-pressed");
    }

    const url = new URL(window.location.href);
    url.searchParams.set("tab", target === 1 ? "settings" : "dashboard");
    window.history.replaceState({}, "", url);
  });
});

const actionContainer = document.querySelector(".action-container");
const actionContents = document.querySelectorAll(".action-content-container");
const exitBtn = document.querySelector(".exit-btn");

function openAction(selector) {
  if (!actionContainer) return;
  actionContainer.classList.add("show");
  actionContents.forEach((content) => content.classList.remove("show"));
  const target = document.querySelector(selector);
  if (target) target.classList.add("show");
}

function closeAction() {
  if (!actionContainer) return;
  actionContainer.classList.remove("show");
  actionContents.forEach((content) => content.classList.remove("show"));
}

if (exitBtn) {
  exitBtn.addEventListener("click", closeAction);
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeAction();
});

function fallbackCopyText(text) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    document.execCommand("copy");
  } finally {
    document.body.removeChild(textarea);
  }
}

async function copyFrom(sourceSelector, label) {
  const source = document.querySelector(sourceSelector);
  if (!source) return;

  const text = source.textContent.trim();
  const original = label.textContent;

  try {
    await navigator.clipboard.writeText(text);
  } catch {
    fallbackCopyText(text);
  }

  label.textContent = "Copied";
  setTimeout(() => {
    label.textContent = original;
  }, 2000);
}

document
  .querySelectorAll(".more-options-container[data-action]")
  .forEach((element) => {
    element.addEventListener("click", () => {
      switch (element.dataset.action) {
        case "withdraw":
          openAction(".withdraw");
          break;
        case "copy-link":
          copyFrom(".refLink", element.querySelector(".copyLink") || element);
          break;
        case "copy-code":
          copyFrom(".refCode", element.querySelector(".copyCode") || element);
          break;
        case "copy-invite":
          copyFrom(
            ".inviteContactsTxt",
            element.querySelector(".copyInviteTxtBtn") || element,
          );
          break;
      }
    });
  });

const actionMap = {
  username: ".change-username",
  "display-name": ".change-display",
  password: ".change-password",
  "payout-account": ".update-withdrawal-account",
};

document.querySelectorAll(".modify[data-action]").forEach((button) => {
  button.addEventListener("click", () => {
    const selector = actionMap[button.dataset.action];
    if (selector) openAction(selector);
  });
});

const upgradeTier = document.querySelector(".upgradeTier");
if (upgradeTier) {
  upgradeTier.addEventListener("click", () => {
    openAction(".upgrade-tier-plan");
  });
}

const hamburgerBtn = document.getElementById("hamburger-btn");
const navLinks = document.getElementById("nav-links");

if (hamburgerBtn && navLinks) {
  hamburgerBtn.addEventListener("click", () => {
    const isExpanded = navLinks.classList.toggle("active");
    hamburgerBtn.setAttribute("aria-expanded", isExpanded);
  });
}
