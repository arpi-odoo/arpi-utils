import { Component, proxy, useProps } from "@odoo/owl";
import { registry } from "@web/core/registry";
import { checkFileSize, useFileUploader } from "@web/core/utils/files";
import { useService } from "@web/core/utils/hooks";
import { uniqueId } from "@web/core/utils/functions";
import { standardWidgetProps } from "@web/views/widgets/standard_widget_props";

/**
 * "Upload Images" button of a call: uploads several images at once, straight
 * to the server, instead of adding them one by one in the form (where every
 * new image sends all the unsaved ones to the server again).
 *
 * The picker is opened natively by a <label> of a file input in the page,
 * not by clicking a detached input from script after saving the record (as
 * the standard attach_document widget does), which Firefox's file dialog
 * doesn't handle well: the record is saved once the files are chosen.
 */
export class CallImagesUpload extends Component {
    static template = "eva.CallImagesUpload";
    props = useProps(standardWidgetProps);

    setup() {
        this.action = useService("action");
        this.notification = useService("notification");
        this.orm = useService("orm");
        this.uploadFiles = useFileUploader();
        this.inputId = uniqueId("eva_call_images_upload_");
        this.state = proxy({ uploading: 0 });
    }

    async onFilesSelected(ev) {
        const files = [...ev.target.files];
        ev.target.value = "";
        if (!files.length || this.state.uploading) {
            return;
        }
        if (!files.every((file) => checkFileSize(file.size, this.notification))) {
            return;
        }
        const record = this.props.record;
        if (!(await record.save())) {
            return;
        }
        this.state.uploading = files.length;
        try {
            const attachments = await this.uploadFiles("/web/binary/upload_attachment", {
                csrf_token: odoo.csrf_token,
                ufile: files,
                model: record.resModel,
                id: record.resId,
            });
            if (!attachments) {
                return;
            }
            const action = await this.orm.call(record.resModel, "action_attach_images", [record.resId], {
                attachment_ids: attachments.map((attachment) => attachment.id),
            });
            await record.load();
            if (action) {
                await this.action.doAction(action);
            }
        } finally {
            this.state.uploading = 0;
        }
    }
}

registry.category("view_widgets").add("eva_call_images_upload", {
    component: CallImagesUpload,
});
