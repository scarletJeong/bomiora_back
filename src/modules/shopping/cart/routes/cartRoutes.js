const express = require('express');
const router = express.Router();
const cartController = require('../controllers/CartController');

router.post('/add', (req, res) => cartController.addToCart(req, res));
router.get('/', (req, res) => cartController.getCart(req, res));
router.get('/purchase-permission', (req, res) => cartController.getPurchasePermission(req, res));
router.get('/shipping-cost', (req, res) => cartController.getShippingCost(req, res));
router.post('/shipping-cost', (req, res) => cartController.getShippingCost(req, res));
router.post('/send-cost', (req, res) => cartController.updateSendCost(req, res));
router.get('/recommend', (req, res) => cartController.getRecommendProducts(req, res));
router.post('/generate-order-id', (req, res) => cartController.generateOrderIdEndpoint(req, res));
router.post('/healthprofile', (req, res) => cartController.saveHealthProfileForPrescription(req, res));
router.post('/save-health-profile-cart', (req, res) => cartController.saveHealthProfileCart(req, res));
router.put('/update/:ctId', (req, res) => cartController.updateCartQuantity(req, res));
router.put('/select', (req, res) => cartController.syncCartSelection(req, res));
router.post('/checkout-validate', (req, res) => cartController.validateCheckout(req, res));
router.post('/remove-many', (req, res) => cartController.removeCartItems(req, res));
router.delete('/remove/:ctId', (req, res) => cartController.removeCartItem(req, res));

module.exports = router;
