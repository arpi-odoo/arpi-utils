// Adds an "r+ & Approve" button next to "Submit review" in GitHub's
// review dialog. Clicking it writes "@robodoo r+" in the review body,
// selects "Approve" and submits the review.
(() => {
    "use strict";

    const COMMAND = "@robodoo r+";
    const MARK = "robodooRplus";

    const text = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();

    function findSubmitButton(root) {
        return [...root.querySelectorAll('button, input[type="submit"]')].find(
            (b) => !b.classList.contains("robodoo-rplus-btn") &&
                (text(b) || b.value || "").startsWith("Submit review"),
        );
    }

    function findApproveRadio(root) {
        return [...root.querySelectorAll('input[type="radio"]')].find(isApproveRadio);
    }

    function isApproveRadio(r) {
        if (/^approve$/i.test(r.value)) {
            return true;
        }
        const label = r.labels && r.labels[0];
        return Boolean(label) && /^Approve\b/.test(text(label));
    }

    // A review form is a container holding a textarea, an "Approve" radio
    // and a "Submit review" button (works for both the new React dialog
    // and the classic form).
    function findReviewForms() {
        const forms = new Set();
        for (const radio of document.querySelectorAll('input[type="radio"]')) {
            if (!isApproveRadio(radio)) {
                continue;
            }
            let node = radio.parentElement;
            while (node && node !== document.body) {
                if (node.querySelector("textarea") && findSubmitButton(node)) {
                    forms.add(node);
                    break;
                }
                node = node.parentElement;
            }
        }
        return forms;
    }

    function setTextareaValue(textarea, value) {
        // Go through the native setter so React notices the change.
        const setter = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype, "value",
        ).set;
        setter.call(textarea, value);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.dispatchEvent(new Event("change", { bubbles: true }));
    }

    async function approve(form, button) {
        const textarea = form.querySelector("textarea");
        const radio = findApproveRadio(form);
        if (!textarea || !radio) {
            return;
        }
        button.disabled = true;

        const current = textarea.value.trim();
        if (!current.includes(COMMAND)) {
            setTextareaValue(textarea, current ? `${current}\n\n${COMMAND}` : COMMAND);
        }
        if (!radio.checked) {
            radio.click();
        }
        // Let React re-render with the new state before submitting.
        await new Promise((resolve) => setTimeout(resolve, 100));

        const submit = findSubmitButton(form);
        if (!radio.checked || !textarea.value.includes(COMMAND) || !submit || submit.disabled) {
            button.disabled = false;
            console.warn("[robodoo r+] could not prepare the review, not submitting");
            return;
        }
        submit.click();
    }

    function inject() {
        for (const form of findReviewForms()) {
            if (form.dataset[MARK]) {
                continue;
            }
            const submit = findSubmitButton(form);
            if (!submit) {
                continue;
            }
            form.dataset[MARK] = "1";
            const button = document.createElement("button");
            button.type = "button";
            button.className = "robodoo-rplus-btn";
            button.textContent = "R+";
            button.title = `Write "${COMMAND}", approve and submit`;
            button.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                approve(form, button);
            });
            // The submit button sits in wrapper(s) (tooltip, etc.): climb to
            // the element that is a sibling of "Cancel" in the footer.
            let anchor = submit;
            while (anchor.parentElement && anchor.parentElement.childElementCount === 1) {
                anchor = anchor.parentElement;
            }
            anchor.parentElement.insertBefore(button, anchor);
        }
    }

    let scheduled = false;
    new MutationObserver(() => {
        if (!scheduled) {
            scheduled = true;
            requestAnimationFrame(() => {
                scheduled = false;
                inject();
            });
        }
    }).observe(document.body, { childList: true, subtree: true });
    inject();
})();
