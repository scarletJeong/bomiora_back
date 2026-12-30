const express = require('express');
const router = express.Router();
const reserveController = require('../controllers/ReserveController');

router.get('/search', (req, res) => reserveController.search(req, res));
router.get('/filters', (req, res) => reserveController.filters(req, res));
router.get('/consent', (req, res) => reserveController.consent(req, res));
router.get('/qualify/options', (req, res) => reserveController.qualifyOptions(req, res));
router.get('/qualify', (req, res) => reserveController.getQualify(req, res));
router.post('/qualify', (req, res) => reserveController.saveQualify(req, res));
router.get('/profile-ready', (req, res) => reserveController.profileReady(req, res));
router.get('/favorites', (req, res) => reserveController.listFavorites(req, res));
router.get('/bookings/count', (req, res) => reserveController.bookingCount(req, res));
router.get('/bookings', (req, res) => reserveController.listBookings(req, res));
router.post('/bookings', (req, res) => reserveController.createBooking(req, res));
router.get('/bookings/:id', (req, res) => reserveController.bookingDetail(req, res));
router.post('/bookings/:id/cancel', (req, res) => reserveController.cancelBooking(req, res));
router.get('/:id/slots', (req, res) => reserveController.slots(req, res));
router.get('/:id/consult-options', (req, res) => reserveController.consultOptions(req, res));
router.post('/:id/favorite', (req, res) => reserveController.toggleFavorite(req, res));
router.get('/:id', (req, res) => reserveController.detail(req, res));

module.exports = router;
