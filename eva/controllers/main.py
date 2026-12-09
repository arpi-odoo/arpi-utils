from odoo import http
from odoo.http import request
from odoo.tools import consteq


class EvaWebsite(http.Controller):

    @http.route('/team', type='http', auth='public', website=True, sitemap=True)
    def team_page(self, **kwargs):
        teams = request.env['eva.team'].sudo().search([('short_name', '=', 'TS')], order='name')
        players = request.env['eva.player'].sudo()
        for team in teams:
            players |= team.captain_id + (team.player_ids - team.captain_id)
        captain_ids = set(teams.captain_id.ids)
        return request.render('eva.team_page_template', {'players': players, 'captain_ids': captain_ids})

    @http.route('/eva/sessions/<int:uid>/<string:token>.ics', type='http', auth='public')
    def eva_sessions_feed(self, uid, token, **kwargs):
        user = request.env['res.users'].sudo().browse(uid)
        if not user.exists() or not user.eva_session_feed_token or not consteq(user.eva_session_feed_token, token):
            return request.not_found()

        sessions = request.env['eva.session'].sudo().search([('player_ids.user_id', '=', user.id)])
        content = sessions._get_ics_feed()
        return request.make_response(content, [
            ('Content-Type', 'text/calendar; charset=utf-8'),
            ('Content-Length', len(content)),
        ])

    @http.route('/eva/call_trainer/<int:participant_id>/<int:round_number>/image', type='http', auth='user')
    def eva_call_trainer_image(self, participant_id, round_number, **kwargs):
        """Serve a Call Trainer round's image to its player only, and only once
        that round has been reached, without exposing which call it belongs to."""
        participant = request.env['eva.call.training.participant'].sudo().browse(participant_id)
        if not participant.exists() or participant.user_id != request.env.user:
            return request.not_found()
        reached = participant.answered_count + (1 if participant.state == 'playing' else 0)
        rounds = participant.training_id.round_ids.sorted('sequence')
        if not 1 <= round_number <= min(reached, len(rounds)):
            return request.not_found()
        image = rounds[round_number - 1].image_id
        field = 'image_training' if image.image_training else 'image'
        stream = request.env['ir.binary']._get_image_stream_from(image, field, filename='call')
        return stream.get_response(content_security_policy=None)

    @http.route('/eva/call_trainer/<int:training_id>/image/<string:token>', type='http', auth='user')
    def eva_call_trainer_training_image(self, training_id, token, **kwargs):
        """Serve one of the images of a Call Trainer's map to its players, under
        an opaque URL that doesn't tell which call it belongs to. All of them are
        preloaded when the training starts, so that the rounds show instantly."""
        training = request.env['eva.call.training'].sudo().browse(training_id)
        if not training.exists() or request.env.user not in training.participant_ids.user_id:
            return request.not_found()
        image = next((
            image for image in training._get_trainer_images()
            if consteq(training._get_image_token(image), token)
        ), None)
        if not image:
            return request.not_found()
        field = 'image_training' if image.image_training else 'image'
        stream = request.env['ir.binary']._get_image_stream_from(image, field, filename='call')
        # The URL is unique to this training and image: let the browser keep it.
        stream.max_age = 24 * 3600
        return stream.get_response(content_security_policy=None)
