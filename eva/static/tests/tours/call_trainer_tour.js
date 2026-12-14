import { registry } from "@web/core/registry";

registry.category("web_tour.tours").add("eva_call_trainer_solo", {
    steps: () => [
        {
            content: "Open the Call Trainer from the map",
            trigger: "button[name=action_open_call_trainer]",
            run: "click",
        },
        {
            trigger: "#eva_ct_rounds",
            run: "edit 2",
        },
        {
            trigger: "#eva_ct_lives",
            run: "edit 0",
        },
        {
            trigger: "button:contains(Play solo)",
            run: "click",
        },
        {
            content: "The countdown is shown before the first round",
            trigger: ".o_eva_call_trainer_countdown",
        },
        {
            content: "The round's image comes from the preloaded bundle, from memory",
            trigger: ".o_eva_call_trainer_image[src^='blob:']",
        },
        {
            trigger: ".o_eva_call_trainer input:enabled",
            run: "edit definitely not a call && press Enter",
        },
        {
            content: "Wrong answer: the right call is revealed",
            trigger: ".o_eva_call_trainer_feedback:contains(It was)",
        },
        {
            content: "Sudden death: straight to the results",
            trigger: ".o_eva_call_trainer h2:contains(results)",
        },
        {
            trigger: ".o_eva_call_trainer .card:contains(Answered)",
        },
        {
            trigger: ".o_eva_call_trainer button:contains(Back)",
            run: "click",
        },
        {
            content: "The training shows up in the history",
            trigger: ".o_eva_call_trainer h4:contains(My last trainings)",
        },
    ],
});

registry.category("web_tour.tours").add("eva_call_trainer_menu", {
    steps: () => [
        {
            content: "Opened from the menu, on a map",
            trigger: ".o_eva_call_trainer .o_eva_call_trainer_map_select",
        },
        {
            content: "The former sub menus are stat buttons",
            trigger: ".o_eva_call_trainer .oe_stat_button:contains(Scores)",
        },
        {
            trigger: ".o_eva_call_trainer .oe_stat_button:contains(Call Stats)",
        },
        {
            trigger: ".o_eva_call_trainer .oe_stat_button:contains(Trainings)",
        },
        {
            content: "Change the map",
            trigger: ".o_eva_call_trainer_map_select",
            run: "selectByLabel Menu Tour Map B",
        },
        {
            content: "The map's banner and name follow the selection",
            trigger: ".o_eva_call_trainer_hero h2:contains(Menu Tour Map B)",
        },
        {
            trigger: ".o_eva_call_trainer p:contains(1 calls, 1 images)",
        },
        {
            trigger: "#eva_ct_rounds",
            run: "edit 1",
        },
        {
            trigger: "button:contains(Play solo)",
            run: "click",
        },
        {
            content: "The training is on the chosen map",
            trigger: ".o_eva_call_trainer_countdown",
        },
        {
            trigger: ".o_eva_call_trainer input:enabled",
            run: "edit Mid && press Enter",
        },
        {
            trigger: ".o_eva_call_trainer h2:contains(Menu Tour Map B: results)",
        },
    ],
});
