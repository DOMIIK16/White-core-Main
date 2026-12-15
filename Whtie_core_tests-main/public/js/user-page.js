const dropBtn = document.querySelector(".drop");
const sidePane = document.querySelector(".side-pane");

if (dropBtn && sidePane) {
  dropBtn.addEventListener("click", () => {
    sidePane.classList.toggle("drop-pressed");
  });
}

const pages = document.querySelectorAll(".page");

function switchTab(tab) {
  if (!tab) return;

  pages.forEach((page) => {
    page.classList.toggle("active", page.dataset.page === tab);
  });

  if (sidePane) {
    sidePane.classList.remove("drop-pressed");
  }

  const url = new URL(window.location.href);
  url.searchParams.set("tab", tab);
  window.history.replaceState({}, "", url);
}

document.querySelectorAll(".option[data-tab]").forEach((option) => {
  option.addEventListener("click", () => switchTab(option.dataset.tab));
});

document.querySelectorAll("[data-tab-link]").forEach((element) => {
  element.addEventListener("click", () => switchTab(element.dataset.tabLink));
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

async function trackShare(element) {
  try {
    const response = await fetch("/quests/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      keepalive: true,
    });
    if (response.ok && element) {
      const original = element.textContent;
      element.textContent = "Counted ✓";
      setTimeout(() => {
        element.textContent = original;
      }, 2000);
    }
  } catch {
    // Share tracking is best effort; sharing itself must still work.
  }
}

async function copyFrom(sourceSelector, label, track = false) {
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

  if (track) trackShare();
}

document.querySelectorAll(".more-options-container[data-action]").forEach((element) => {
  element.addEventListener("click", () => {
    switch (element.dataset.action) {
      case "withdraw":
        openAction(".withdraw");
        break;
      case "copy-link":
        copyFrom(".refLink", element.querySelector(".copyLink") || element, true);
        break;
      case "copy-code":
        copyFrom(".refCode", element.querySelector(".copyCode") || element, true);
        break;
      case "copy-invite":
        copyFrom(".inviteContactsTxt", element.querySelector(".copyInviteTxtBtn") || element, true);
        break;
    }
  });
});

function referralMessage() {
  const link = document.querySelector(".refLink")?.textContent.trim() || "";
  const code = document.querySelector(".refCode")?.textContent.trim() || "";
  return {
    link,
    message: `Join me on White Core and start earning. Use my referral code ${code}: ${link}`,
  };
}

document.querySelectorAll(".share-btn[data-share]").forEach((button) => {
  button.addEventListener("click", () => {
    const { link, message } = referralMessage();
    const network = button.dataset.share;
    let url = "";

    if (network === "whatsapp") {
      url = `https://wa.me/?text=${encodeURIComponent(message)}`;
    } else if (network === "telegram") {
      url = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(message)}`;
    } else if (network === "x") {
      url = `https://twitter.com/intent/tweet?text=${encodeURIComponent(message)}`;
    }

    trackShare(button);
    if (url) window.open(url, "_blank", "noopener");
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

document.querySelectorAll("form[data-confirm]").forEach((form) => {
  form.addEventListener("submit", (event) => {
    const message = form.getAttribute("data-confirm") || "Are you sure?";
    if (!window.confirm(message)) {
      event.preventDefault();
    }
  });
});

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const text = button.getAttribute("data-copy") || "";
    const original = button.textContent;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      fallbackCopyText(text);
    }
    button.textContent = "Copied";
    setTimeout(() => {
      button.textContent = original;
    }, 1800);
  });
});
