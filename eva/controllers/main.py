import json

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

    def _get_trainer_map(self, map_id):
        """The map, if the user may train on it (i.e. read it)."""
        game_map = request.env['eva.map'].browse(map_id).exists()
        if not game_map or not game_map.has_access('read'):
            return None
        return game_map

    @http.route('/eva/call_trainer/<int:map_id>/images', type='http', auth='user')
    def eva_call_trainer_images(self, map_id, **kwargs):
        """All the Call Trainer images of a map in a single response, so that
        a training never waits for an image, at the cost of a single request.

        Body: a 4-byte big-endian length, a JSON header of that length listing
        ``[key, mimetype, size]`` for each image, then the images' bytes one
        after the other in the same order. The URL is versioned (``v``) with
        the images, hence cached for long."""
        if not self._get_trainer_map(map_id):
            return request.not_found()
        images = request.env['eva.map.call.image'].sudo()._get_trainer_bundle_images(map_id)
        header, contents = [], []
        for image in images:
            content = image._get_trainer_content()
            if not content:
                continue
            header.append([image._get_trainer_key(), content.mimetype, content.size])
            contents.append(content.content)
        header = json.dumps(header).encode()
        body = b''.join([len(header).to_bytes(4, 'big'), header, *contents])
        return request.make_response(body, [
            ('Content-Type', 'application/octet-stream'),
            ('Content-Length', str(len(body))),
            ('Cache-Control', 'private, max-age=31536000, immutable'),
        ])

    @http.route('/eva/call_trainer/<int:map_id>/image/<string:key>', type='http', auth='user')
    def eva_call_trainer_image(self, map_id, key, **kwargs):
        """One image by its key, for the few not in the bundle (e.g. from a
        call archived since) or if the bundle could not be loaded."""
        if not self._get_trainer_map(map_id):
            return request.not_found()
        images = request.env['eva.map.call.image'].sudo().with_context(active_test=False).search([('map_id', '=', map_id)])
        image = next((image for image in images if consteq(image._get_trainer_key(), key)), None)
        if not image:
            return request.not_found()
        field = 'image_training' if image.image_training else 'image'
        stream = request.env['ir.binary']._get_image_stream_from(image, field, filename='call')
        stream.max_age = 24 * 3600
        return stream.get_response(content_security_policy=None)
